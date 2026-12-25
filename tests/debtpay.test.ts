// Cards & loans, quicker to pay (2026-12-24): Minimum / Planned / Full buttons on the payment
// form, "Due in 3 days" style status on the rows, Pay from the Money list, and the card's sheet
// opened from Home (its saves reload Home instead of the Money view).
import { describe, expect, it } from 'vitest';
import { createRepo, type Repo } from '../src/db/repo.js';
import { dueStatus, payChoices } from '../src/routes/debts.js';
import { el, loadPage, type FakeDocument, type FakeEl, type Page } from './fakedom.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const TODAY = '2026-12-17';

/** An app at a fixed moment (UTC), two people signed in. */
async function app(at: string) {
  let t = Date.now(); // sign in on the real clock, then move the app's clock
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => t);
  addUser(ctx.db, 'sam', 'sam-password-1', 'Sam');
  const me = await signInAs(ctx, 'me', 'correct horse battery');
  const sam = await signInAs(ctx, 'sam', 'sam-password-1');
  t = Date.parse(at);
  return { ...ctx, me, sam, repo: createRepo(ctx.db, ctx.userId) };
}

function acct(r: Repo, input: Parameters<Repo['createAccount']>[0], today = TODAY): number {
  const res = r.createAccount(input, today);
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}
const bal = (r: Repo, id: number): number => r.getAccount(id, TODAY)!.balanceCents;
const labels = (c: ReturnType<typeof payChoices>): string[] => c.map((x) => `${x.label} ${x.input}`);

describe('payChoices', () => {
  it('minimum, planned and full, in that order', () => {
    expect(labels(payChoices(123_456, 3_500, 20_000))).toEqual(['Minimum 35.00', 'Planned 200.00', 'Full 1234.56']);
  });

  it('only the ones that apply', () => {
    expect(labels(payChoices(50_000, null, null))).toEqual(['Full 500.00']);
    expect(labels(payChoices(50_000, 3_500, null))).toEqual(['Minimum 35.00', 'Full 500.00']);
    expect(labels(payChoices(50_000, null, 20_000))).toEqual(['Planned 200.00', 'Full 500.00']);
    expect(payChoices(0, 3_500, 20_000)).toEqual([]); // nothing owed
    expect(payChoices(-500, 3_500, 20_000)).toEqual([]); // in credit
  });

  it('never more than is owed, and one button per amount (the fuller name wins)', () => {
    expect(labels(payChoices(10_000, 3_500, 20_000))).toEqual(['Minimum 35.00', 'Full 100.00']); // plan capped = full
    expect(labels(payChoices(2_000, 3_500, 20_000))).toEqual(['Full 20.00']); // all three the same
    expect(labels(payChoices(50_000, 20_000, 20_000))).toEqual(['Planned 200.00', 'Full 500.00']);
  });

  it('no Full button when it is more than one payment can be', () => {
    expect(labels(payChoices(2_000_000_00, 3_500, 50_000))).toEqual(['Minimum 35.00', 'Planned 500.00']);
  });
});

describe('dueStatus', () => {
  const s = (today: string, dueDay: number | null, owedCents = 10_000, paymentDates: string[] = []): string =>
    dueStatus(today, { dueDay, owedCents, paidThisMonthCents: paymentDates.length ? 1 : 0, paymentDates }).text;
  const tone = (today: string, paymentDates: string[] = []): string =>
    dueStatus(today, { dueDay: 15, owedCents: 1, paidThisMonthCents: 0, paymentDates }).tone;

  it('each case', () => {
    expect(s('2026-12-15', 15)).toBe('Due today');
    expect(s('2026-12-14', 15)).toBe('Due tomorrow');
    expect(s('2026-12-12', 15)).toBe('Due in 3 days');
    expect(s('2026-12-05', 15)).toBe('Due in 10 days');
    expect(s('2026-12-04', 15)).toBe('Due on the 15th');
    expect(s('2026-12-16', 15)).toBe('Due date passed');
    expect(s('2026-12-04', 15, 10_000, ['2026-12-02'])).toBe('Paid this month');
    expect(s('2026-12-15', 15, 10_000, ['2026-12-15'])).toBe('Paid this month');
    expect(s('2026-12-16', null)).toBe(''); // no due day
    expect(s('2026-12-16', null, 10_000, ['2026-12-02'])).toBe('Paid this month'); // no due day, paid
    expect(s('2026-12-16', 15, 0)).toBe(''); // nothing owed
    expect(s('2026-12-16', 15, 0, ['2026-12-05'])).toBe(''); // paid off
  });

  it('once this month is met it counts towards next month, across the month end', () => {
    expect(s('2026-12-16', 15, 10_000, ['2026-12-10'])).toBe('Due on the 15th'); // Jan 15, 30 days off
    expect(s('2026-12-31', 1, 10_000, ['2026-11-30'])).toBe('Due tomorrow'); // paid for Dec 1; Jan 1 next
    expect(s('2027-01-01', 1, 10_000, ['2026-12-31'])).toBe('Paid this month'); // paid the day before
    expect(s('2027-01-15', 3, 10_000, ['2026-12-30'])).toBe('Due on the 3rd'); // early for Jan 3; Feb 3 next
    expect(s('2026-12-28', 3, 10_000, ['2026-11-30'])).toBe('Due in 6 days'); // Nov 30 covered Dec 3
    expect(s('2026-12-28', 3, 10_000, ['2026-11-30', '2026-12-20'])).toBe('Next payment made');
  });

  it('a late payment covers the due date it missed, and only a second one the next', () => {
    expect(s('2026-12-20', 15, 10_000, ['2026-12-17'])).toBe('Due on the 15th'); // Jan 15
    expect(s('2026-12-20', 15, 10_000, ['2026-12-17', '2026-12-19'])).toBe('Next payment made');
    expect(s('2026-12-20', 15, 10_000, ['2026-11-15'])).toBe('Due date passed'); // that one was for Nov 15
  });

  it('a payment dated after today (scheduled) does not count yet', () => {
    expect(s('2026-12-14', 15, 10_000, ['2026-12-25'])).toBe('Due tomorrow');
  });

  it('tones: paid is ok; today, tomorrow and passed are a warning', () => {
    expect(tone('2026-12-16', ['2026-12-10', '2026-12-16'])).toBe('ok');
    expect(tone('2026-12-15')).toBe('warn');
    expect(tone('2026-12-16')).toBe('warn');
    expect(tone('2026-12-12')).toBe('');
  });

  it('a due day past the end of a short month falls on its last day', () => {
    expect(s('2027-02-28', 31)).toBe('Due today');
    expect(s('2027-02-27', 30)).toBe('Due tomorrow');
    expect(s('2028-02-28', 31)).toBe('Due tomorrow'); // leap year: the 29th
    expect(s('2027-02-20', 31)).toBe('Due in 8 days');
    expect(s('2026-11-30', 31)).toBe('Due today');
    expect(s('2027-02-01', 31)).toBe('Due on the 28th'); // not the 31st, which February doesn't have
  });
});

describe('payment form: amount buttons', () => {
  it('shows Minimum, Planned and Full with their amounts, hidden until app.js shows them', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 123_456, minCents: 3_500, planCents: 20_000, dueDay: 28 });
    const html = (await h.me.get(`/savings/debts/${visa}/pay`, true)).text;
    expect(html).toContain('<div class="pay-quick" data-pay-quick hidden>');
    expect(html).toContain('<button type="button" class="day-chip" data-pay-fill="35.00" data-pay-cents="3500">Minimum $35.00</button>');
    expect(html).toContain('data-pay-fill="200.00" data-pay-cents="20000">Planned $200.00</button>');
    expect(html).toContain('data-pay-fill="1234.56" data-pay-cents="123456">Full $1,234.56</button>');
    expect(html.indexOf('Minimum $35.00')).toBeLessThan(html.indexOf('Planned $200.00'));
    expect(html.indexOf('Planned $200.00')).toBeLessThan(html.indexOf('Full $1,234.56'));
    expect(html).not.toMatch(/\son[a-z]+=/); // no inline handlers
  });

  it('collapses the same amount into one button, capped at what is owed', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 10_000, minCents: 3_500, planCents: 20_000 });
    const html = (await h.me.get(`/savings/debts/${visa}/pay`, true)).text;
    expect(html).toContain('Minimum $35.00');
    expect(html).toContain('Full $100.00');
    expect(html).not.toContain('Planned');
    expect(html.match(/data-pay-fill=/g)).toHaveLength(2);
  });

  type P = Page & { amount: FakeEl; min: FakeEl; full: FakeEl; box: FakeEl; dlg: FakeEl };
  function page(value: string): P {
    let parts: Omit<P, keyof Page> | undefined;
    const p = loadPage((doc: FakeDocument) => {
      const amount = el(doc, 'input', { name: 'amount', inputmode: 'decimal' });
      amount.value = value;
      const min = el(doc, 'button', { type: 'button', 'data-pay-fill': '35.00', 'data-pay-cents': '3500' });
      const full = el(doc, 'button', { type: 'button', 'data-pay-fill': '1234.56', 'data-pay-cents': '123456' });
      const box = el(doc, 'div', { 'data-pay-quick': '', hidden: '' }, min, full);
      const form = el(doc, 'form', { method: 'post', 'hx-post': '/savings/debts/1/pay' }, box, amount);
      const dlg = el(doc, 'dialog', { id: 'sheet' }, el(doc, 'div', { id: 'sheet-body' }, form));
      doc.body.append(dlg);
      dlg.showModal();
      parts = { amount, min, full, box, dlg };
    });
    return Object.assign(p, parts!);
  }

  it('show up with the one matching the amount pressed', () => {
    const p = page('35');
    expect(p.box.hidden).toBe(false);
    expect(p.min.classList.contains('on')).toBe(true);
    expect(p.full.classList.contains('on')).toBe(false);
  });

  it('a tap fills the amount, presses that one, and closing then asks first', () => {
    const p = page('35.00');
    p.doc.dispatch('click', { target: p.full });
    expect(p.amount.value).toBe('1234.56');
    expect(p.full.classList.contains('on')).toBe(true);
    expect(p.min.classList.contains('on')).toBe(false);
    p.answerConfirm = false;
    expect(p.doc.dispatch('cancel', { target: p.dlg }).defaultPrevented).toBe(true);
    expect(p.confirms).toEqual(['Discard what you typed?']);
  });

  it('tapping the amount already there changes nothing (closing doesn\'t ask)', () => {
    const p = page('35.00');
    p.doc.dispatch('click', { target: p.min });
    expect(p.doc.dispatch('cancel', { target: p.dlg }).defaultPrevented).toBe(false);
    expect(p.confirms).toEqual([]);
  });

  it('typing another amount un-presses them', () => {
    const p = page('35.00');
    p.amount.value = '1,234.56';
    p.doc.dispatch('input', { target: p.amount });
    expect(p.full.classList.contains('on')).toBe(true);
    p.amount.value = '50';
    p.doc.dispatch('input', { target: p.amount });
    expect(p.min.classList.contains('on')).toBe(false);
    expect(p.full.classList.contains('on')).toBe(false);
  });

  it('a form swapped into the sheet gets them too', () => {
    const p = page('');
    const body = p.doc.getElementById('sheet-body')!;
    const amount = el(p.doc, 'input', { name: 'amount' });
    const min = el(p.doc, 'button', { type: 'button', 'data-pay-fill': '35.00', 'data-pay-cents': '3500' });
    const box = el(p.doc, 'div', { 'data-pay-quick': '', hidden: '' }, min);
    body.replaceChildren(el(p.doc, 'form', { method: 'post' }, box, amount));
    p.doc.dispatch('htmx:afterSwap', { detail: { target: body } });
    expect(box.hidden).toBe(false);
    p.doc.dispatch('click', { target: min });
    expect(amount.value).toBe('35.00');
  });
});

describe('status on the rows', () => {
  it('Home and the Money list say when it is due, or that it is paid this month', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000, dueDay: 18 });
    const loan = acct(h.repo, { name: 'Car loan', kind: 'loan', openingCents: 90_000, dueDay: 5 });
    acct(h.repo, { name: 'Store card', kind: 'card', openingCents: 10_000 });
    const home = (await h.me.get('/')).text;
    expect(home).toContain('<span class="t-warn">Due tomorrow</span>');
    expect(home).toContain('<span class="t-warn">Due date passed</span>');
    const money = (await h.me.get('/savings')).text;
    expect(money).toContain('<p class="debt-status t-warn">Due tomorrow</p>');
    expect(money).toContain('<p class="debt-status t-warn">Due date passed</p>');
    expect(money.match(/class="debt-status/g)).toHaveLength(2); // the store card has no due day
    // a late payment covers the Dec 5 it missed: the loan now counts towards Jan 5
    expect(h.repo.recordPayment({ fromId: null, toId: loan, amountCents: 10_000, date: TODAY }, TODAY).ok).toBe(true);
    expect((await h.me.get('/savings')).text).toContain('<p class="debt-status">Due on the 5th</p>');
    expect(h.repo.recordPayment({ fromId: null, toId: visa, amountCents: 10_000, date: TODAY }, TODAY).ok).toBe(true);
    expect((await h.me.get('/')).text).toContain('<span class="t-ok">Paid this month</span>');
    expect((await h.me.get('/savings')).text).toContain('<p class="debt-status t-ok">Paid this month</p>');
    // the sheet still says the due day
    expect((await h.me.get(`/savings/debts/${loan}`, true)).text).toContain('<span class="due">Due on the 5th</span>');
  });
});

describe('Pay from the Money list', () => {
  it('each card or loan with something owed has a Pay button that opens the payment form in the sheet', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const done = acct(h.repo, { name: 'Done card', kind: 'card', openingCents: 0 });
    const html = (await h.me.get('/savings')).text;
    expect(html).toContain(`<a class="btn btn-secondary debt-pay" href="/savings/debts/${visa}/pay" hx-get="/savings/debts/${visa}/pay" hx-target="#sheet-body" data-sheet-title="Pay Visa" aria-label="Pay Visa">Pay</a>`);
    expect(html).not.toContain(`/savings/debts/${done}/pay`);
  });

  it('saving a payment there swaps the Money view as before', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const form = (await h.me.get(`/savings/debts/${visa}/pay`, true)).text;
    expect(form).toContain(`hx-post="/savings/debts/${visa}/pay" hx-target="#savings-view" hx-swap="outerHTML"`);
    const res = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '200', date: TODAY, from: '', note: '' }, true);
    expect(res.status).toBe(200);
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect(res.headers['hx-reswap']).toBeUndefined();
    expect(res.text).toContain('<div id="savings-view">');
    expect(bal(h.repo, visa)).toBe(30_000);
    const plain = await h.me.post(`/savings/debts/${visa}/pay`, { amount: '1', date: TODAY, from: '', note: '' });
    expect([plain.status, plain.headers['location']]).toEqual([303, '/savings']);
  });
});

describe('a card opened from Home', () => {
  it('Home rows open the card\'s sheet (plain link as the fallback)', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const home = (await h.me.get('/')).text;
    expect(home).toContain(`href="/savings/debts/${visa}?from=home" hx-get="/savings/debts/${visa}?from=home" hx-target="#sheet-body"`);
    const sheet = (await h.me.get(`/savings/debts/${visa}?from=home`, true)).text;
    expect(sheet).toContain(`hx-get="/savings/debts/${visa}/pay?from=home"`);
    expect(sheet).toContain(`hx-get="/savings/debts/${visa}/edit?from=home"`);
    expect(sheet).toContain('href="/" data-close-sheet');
    expect(sheet).not.toContain('#savings-view');
    // without JavaScript it's a page of its own
    expect((await h.me.get(`/savings/debts/${visa}?from=home`)).status).toBe(200);
  });

  it('a payment saved there (htmx) closes the sheet and sends Home back with a toast, not the Money view', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000, planCents: 20_000 });
    const form = (await h.me.get(`/savings/debts/${visa}/pay?from=home`, true)).text;
    expect(form).toContain(`action="/savings/debts/${visa}/pay?from=home" hx-post="/savings/debts/${visa}/pay?from=home" hx-target="#sheet-body" hx-swap="innerHTML"`);
    expect(form).toContain(`href="/savings/debts/${visa}?from=home" data-close-sheet`);
    const res = await h.me.post(`/savings/debts/${visa}/pay?from=home`, { amount: '200', date: TODAY, from: '', note: '' }, true);
    expect(res.status).toBe(200);
    // one round trip: Home's view and the toast come back together (no follow-up GET of Home)
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect(res.headers['hx-retarget']).toBe('#home-view');
    expect(res.headers['hx-reswap']).toBe('outerHTML');
    expect(res.text).toContain('<div id="home-view">');
    expect(res.text).not.toContain('<html');
    expect(res.text).not.toContain('savings-view');
    expect(res.text).toMatch(/Visa<\/span><b>\$300\.00<\/b>/);
    expect(res.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    expect(res.text).toContain('Paid $200.00 to Visa · $300.00 still owed');
    expect(bal(h.repo, visa)).toBe(30_000);
  });

  it('a payment that doesn\'t save stays in the sheet, still from Home', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 5_000 });
    const res = await h.me.post(`/savings/debts/${visa}/pay?from=home`, { amount: '60', date: TODAY, from: '', note: '' }, true);
    expect(res.status).toBe(400);
    expect(res.headers['hx-retarget']).toBe('#sheet-body');
    expect(res.text).toContain('more than you owe');
    expect(res.text).toContain(`hx-post="/savings/debts/${visa}/pay?from=home"`);
  });

  it('without JavaScript a payment from Home goes back to Home', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const res = await h.me.post(`/savings/debts/${visa}/pay?from=home`, { amount: '10', date: TODAY, from: '', note: '' });
    expect([res.status, res.headers['location']]).toEqual([303, '/']);
    expect(bal(h.repo, visa)).toBe(49_000);
  });

  it('everything else in the sheet keeps "from Home" too: interest, edit, goal, hide, delete a payment', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    const home = async (url: string, body: Record<string, string>) => {
      const res = await h.me.post(`${url}?from=home`, body, true);
      expect(res.status).toBe(200);
      expect(res.headers['hx-trigger']).toBe('closeSheet');
      expect([res.headers['hx-retarget'], res.headers['hx-reswap']]).toEqual(['#home-view', 'outerHTML']);
      expect(res.text).toContain('<div id="home-view">');
      expect(res.text).toContain('<div id="toast" hx-swap-oob="innerHTML">');
    };
    for (const p of ['interest', 'edit', 'goal']) {
      const html = (await h.me.get(`/savings/debts/${visa}/${p}?from=home`, true)).text;
      expect(html).toContain('?from=home" hx-target="#sheet-body" hx-swap="innerHTML"');
    }
    await home(`/savings/debts/${visa}/interest`, { amount: '12.34', date: '2026-12-05', note: '' });
    await home(`/savings/debts/${visa}`, { name: 'Visa', owed: '505.00', rate: '', minimum: '', plan: '', dueDay: '', color: '#F09595' });
    await home(`/savings/debts/${visa}/goal`, { name: '', byMonth: '' });
    const confirm = (await h.me.get(`/savings/debts/${visa}/goal/delete?from=home`, true)).text;
    expect(confirm).toContain(`hx-post="/savings/debts/${visa}/goal/delete?from=home"`);
    expect(confirm).toContain('hx-target="#sheet-body" hx-swap="innerHTML"');
    await home(`/savings/debts/${visa}/goal/delete`, {});
    const pay = h.repo.recordPayment({ fromId: null, toId: visa, amountCents: 1_000, date: TODAY }, TODAY);
    if (!pay.ok) throw new Error('pay');
    const sheet = (await h.me.get(`/savings/debts/${visa}?from=home`, true)).text;
    const id = /\/savings\/debt-entries\/(\d+)\/delete\?from=home/.exec(sheet)?.[1];
    expect(id).toBeDefined();
    expect((await h.me.get(`/savings/debt-entries/${id}/delete?from=home`, true)).text).toContain('hx-target="#sheet-body"');
    await home(`/savings/debt-entries/${id}/delete`, {});
    expect(bal(h.repo, visa)).toBe(50_500);
    await home(`/savings/debts/${visa}/archive`, {});
    expect(h.repo.getAccount(visa, TODAY)!.archived).toBe(true);
  });

  it('spending on the card, opened from Home, goes back to Home', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 0 });
    const groceries = h.repo.listCategories().find((c) => c.name === 'Groceries')!.id;
    h.repo.createEntry({ date: TODAY, amountCents: 500, categoryId: groceries, note: '', accountId: visa });
    const sheet = (await h.me.get(`/savings/debts/${visa}?from=home`, true)).text;
    expect(sheet).toMatch(/hx-get="\/entries\/\d+\/edit\?back=%2F"/);
    expect((await h.me.get(`/savings/debts/${visa}`, true)).text).toMatch(/hx-get="\/entries\/\d+\/edit\?back=%2Fsavings"/);
  });

  it('only the person\'s own card', async () => {
    const h = await app('2026-12-17T12:00:00Z');
    const visa = acct(h.repo, { name: 'Visa', kind: 'card', openingCents: 50_000 });
    expect((await h.sam.get(`/savings/debts/${visa}?from=home`, true)).status).toBe(404);
    expect((await h.sam.post(`/savings/debts/${visa}/pay?from=home`, { amount: '1', date: TODAY, from: '', note: '' }, true)).status).toBe(404);
    expect(bal(h.repo, visa)).toBe(50_000);
  });
});

describe('due dates before a card or loan was added', () => {
  it('are not missed payments: the next due date is the one shown', async () => {
    const { dueState } = await import('../src/plan.js');
    // added Dec 24, due on the 5th: Dec 5 was before it existed
    expect(dueState('2026-12-24', 5, [], '2026-12-24')).toMatchObject({ due: '2027-01-05', passed: false, paid: false });
    // without the date it reads as passed (old behaviour)
    expect(dueState('2026-12-24', 5, [])).toMatchObject({ due: '2026-12-05', passed: true });
    // added before the due date: still passed when unpaid
    expect(dueState('2026-12-24', 5, [], '2026-12-01')).toMatchObject({ due: '2026-12-05', passed: true });
    // a back-dated payment after the due date still counts as paying that one late
    expect(dueState('2026-12-24', 5, ['2026-12-06'], '2026-12-20')).toMatchObject({ due: '2027-01-05', paid: false, passed: false });
    // a clock oddity (added "after" today) is ignored
    expect(dueState('2026-12-10', 5, [], '2026-12-24')).toMatchObject({ passed: true });
  });
});

describe('a loan added after this month\'s due date (page)', () => {
  it('shows the next due date, not "Due date passed"', async () => {
    const { debtView } = await import('../src/routes/debts.js');
    const ctx = { today: () => '2026-12-24', money: (c: number) => `$${(c / 100).toFixed(2)}` } as unknown as Parameters<typeof debtView>[0];
    const base = {
      id: 1, name: 'Car loan', kind: 'loan', color: '#5AA9E6', archived: false, openingCents: 100_000, aprBp: 0, planCents: null, minCents: null,
      dueDay: 5, balanceCents: 100_000, plan: null, interestThisYearCents: 0, paidThisMonthCents: 0, paidOffPct: 0, paymentDates: [],
    };
    const added = debtView(ctx, { ...base, addedOn: '2026-12-24' } as never, null);
    expect(added.statusText).toBe('Due on the 5th');
    const older = debtView(ctx, { ...base, addedOn: '2026-11-01' } as never, null);
    expect(older.statusText).toBe('Due date passed');
  });
});
