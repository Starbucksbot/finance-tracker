// Phone UX and client behaviour (critique 2026-12-23): one save per tap, failures that say so,
// sheets that close only on purpose, fresh numbers after resuming, Undo that waits, contrast,
// plain words, and one amount rule shared by the server and the split helper.
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createAuthRepo, createHouseholdRepo, createRepo, type Repo } from '../src/db/repo.js';
import { MAX_BALANCE_CENTS, MAX_CENTS, parseAmount, parseBalance } from '../src/money.js';
import { el, loadPage, type FakeDocument, type FakeEl, type Page } from './fakedom.js';
import { addUser, makeApp, signInAs, USERNAME, PASSWORD } from './helpers.js';

const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

// ---------- the amount rule ----------

describe('amounts: one rule on the server and in the browser', () => {
  const lib = loadPage(() => {}, true).window.moneyLib as unknown as {
    amountCents(s: string, max?: number, allowZero?: boolean, currency?: string): number | null;
  };

  it.each([
    ['1.234,56', 123456], // euro style
    ['1,234.56', 123456], // dollar style
    ['1 234,56', 123456], // French style (space groups)
    ['1\u202f234,56', 123456], // narrow no-break space, as fr-FR formats it
    ['1 234.56', 123456],
    ['12,50 €', 1250], // sign after the number
    ['€12,50', 1250],
    ['$1,234', 123400], // "1,234" is a thousand: nobody writes cents with three digits
    ['1.234.567', null], // over the entry limit, but read as a million (see parseBalance below)
    ['.5', 50],
    [',50', 50],
    ['12,5', 1250],
  ])('parseAmount(%j) → %j', (input, cents) => {
    expect(parseAmount(input)).toBe(cents);
    expect(lib.amountCents(input)).toBe(cents);
  });

  it('reads grouped balances the same way', () => {
    expect(parseBalance('1.234.567')).toBe(123_456_700);
    expect(parseBalance('1.234.567,89')).toBe(123_456_789);
    expect(parseBalance('1,234,567.89')).toBe(123_456_789);
    expect(lib.amountCents('1.234.567,89', MAX_BALANCE_CENTS, true)).toBe(123_456_789);
  });

  // "1.234" stays refused (CLAUDE.md's 3-decimals test): to a euro user it's a thousand, to a
  // dollar user a typo. Refusing it never saves a wrong amount; "1234" or "1.234,00" both work.
  it.each(['1.234', '12.345', '1.234.56', '1,234,56', '1,23,456', '12 50', '1 2345', '1.2345', '12.5.0', '1e3', '-1', '0', 'abc', ''])(
    'refuses %j on both sides',
    (input) => {
      expect(parseAmount(input)).toBeNull();
      expect(lib.amountCents(input)).toBeNull();
    },
  );

  it('agree on thousands of generated inputs', () => {
    const pieces = ['1', '2', '12', '123', '0', '.', ',', ' ', '$', '€', '00', '45', '999', '1000'];
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let i = 0; i < 5000; i++) {
      const s = Array.from({ length: 1 + rnd(6) }, () => pieces[rnd(pieces.length)]).join('');
      expect(lib.amountCents(s), s).toBe(parseAmount(s));
      expect(lib.amountCents(s, MAX_BALANCE_CENTS, true), s).toBe(parseBalance(s));
    }
  });

  it('the split helper uses that rule (no parser of its own)', () => {
    const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(js).toContain('const cents = (text) => lib.amountCents(text, undefined, undefined, document.body?.dataset?.currency);');
    expect(js).not.toMatch(/function cents\(/);
    expect(MAX_CENTS).toBe(10_000_000); // lib.js's default limit
  });

  it('an entry typed the euro way is saved', async () => {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    const r = createRepo(t.db, t.userId);
    const categoryId = String(r.listCategories().find((c) => c.name === 'Groceries')!.id);
    const today = new Date().toISOString().slice(0, 10);
    const res = await t.post('/entries', { type: 'expense', amount: '1.234,56', categoryId, date: today, note: '' });
    expect(res.status).toBe(303);
    expect(t.db.prepare('SELECT amount_cents FROM entries').pluck().get()).toBe(123_456);
    const bad = await t.post('/entries', { type: 'expense', amount: '1.234', categoryId, date: today, note: '' });
    expect(bad.status).toBe(400);
  });
});

// ---------- the browser side, run in a fake page ----------

/** A page with the sheet open on an entry form, and a toast area. */
function sheetPage(): Page & { dlg: FakeEl; form: FakeEl; amount: FakeEl; save: FakeEl; del: FakeEl } {
  let parts: { dlg: FakeEl; form: FakeEl; amount: FakeEl; save: FakeEl; del: FakeEl } | undefined;
  const page = loadPage((doc: FakeDocument) => {
    const amount = el(doc, 'input', { name: 'amount' });
    const save = el(doc, 'button', { type: 'submit', class: 'btn btn-primary' });
    const del = el(doc, 'a', { class: 'btn btn-danger', 'hx-post': '/entries/1/delete' });
    const split = el(doc, 'div', { 'data-split': '', hidden: '' }, el(doc, 'button', { type: 'submit', 'data-split-add': '' }));
    const form = el(doc, 'form', { method: 'post', 'hx-post': '/entries', class: 'sheet-form' }, amount, split, save, del);
    const close = el(doc, 'a', { 'data-close-sheet': '', href: '/' });
    const body = el(doc, 'div', { id: 'sheet-body' }, close, form);
    const dlg = el(doc, 'dialog', { id: 'sheet', class: 'sheet' }, body);
    dlg.rect = { left: 0, right: 400, top: 300, bottom: 800 };
    doc.body.append(el(doc, 'main', { class: 'page' }), dlg, el(doc, 'div', { id: 'toast', role: 'status' }));
    dlg.showModal();
    parts = { dlg, form, amount, save, del };
  });
  return Object.assign(page, parts!);
}

describe('one save per tap', () => {
  it('a second tap while the save is on its way is dropped, and the buttons are off', () => {
    const p = sheetPage();
    const xhr = {};
    expect(p.doc.dispatch('htmx:confirm', { detail: { elt: p.form, verb: 'post' } }).defaultPrevented).toBe(false);
    p.doc.dispatch('htmx:beforeRequest', { detail: { elt: p.form, requestConfig: { verb: 'post' }, xhr } });
    expect(p.save.hasAttribute('disabled')).toBe(true);
    expect(p.del.getAttribute('aria-disabled')).toBe('true');
    expect(p.form.hasAttribute('aria-busy')).toBe(true);
    // the double tap, and the Delete link in the same form, are dropped
    expect(p.doc.dispatch('htmx:confirm', { detail: { elt: p.form, verb: 'post' } }).defaultPrevented).toBe(true);
    expect(p.doc.dispatch('htmx:confirm', { detail: { elt: p.del, verb: 'post' } }).defaultPrevented).toBe(true);
    // reading (GET) is never held up
    expect(p.doc.dispatch('htmx:confirm', { detail: { elt: p.form, verb: 'get' } }).defaultPrevented).toBe(false);
    // the answer came back: usable again
    p.doc.dispatch('htmx:afterRequest', { detail: { xhr } });
    expect(p.save.hasAttribute('disabled')).toBe(false);
    expect(p.del.hasAttribute('aria-disabled')).toBe(false);
    expect(p.form.hasAttribute('aria-busy')).toBe(false);
    expect(p.doc.dispatch('htmx:confirm', { detail: { elt: p.form, verb: 'post' } }).defaultPrevented).toBe(false);
  });

  it('a button that was already off stays off afterwards', () => {
    const p = sheetPage();
    p.save.setAttribute('disabled', '');
    const xhr = {};
    p.doc.dispatch('htmx:beforeRequest', { detail: { elt: p.form, requestConfig: { verb: 'post' }, xhr } });
    p.doc.dispatch('htmx:afterRequest', { detail: { xhr } });
    expect(p.save.hasAttribute('disabled')).toBe(true);
  });

  it('a plain form (no htmx) posts once, then its buttons go off', () => {
    const p = sheetPage();
    const form = el(p.doc, 'form', { method: 'post', action: '/checkin' }, el(p.doc, 'button', { type: 'submit' }));
    p.doc.body.append(form);
    expect(p.doc.dispatch('submit', { target: form }).defaultPrevented).toBe(false);
    p.runTimers(0); // the buttons go off just after (the tapped one still sends its name)
    expect(form.querySelector('button')!.hasAttribute('disabled')).toBe(true);
    expect(p.doc.dispatch('submit', { target: form }).defaultPrevented).toBe(true);
    // back to the page from the next one (bfcache): usable again
    p.dispatchWindow('pageshow', { persisted: true });
    expect(form.querySelector('button')!.hasAttribute('disabled')).toBe(false);
    expect(p.doc.dispatch('submit', { target: form }).defaultPrevented).toBe(false);
  });

  it('leaves forms htmx (or the sign-out handler) already took alone, and GET forms', () => {
    const p = sheetPage();
    const search = el(p.doc, 'form', { method: 'get' });
    p.doc.body.append(search);
    p.doc.dispatch('submit', { target: search });
    expect(p.doc.dispatch('submit', { target: search }).defaultPrevented).toBe(false);
    p.doc.dispatch('submit', { target: p.form, defaultPrevented: true });
    expect(p.form.hasAttribute('data-sent')).toBe(false);
  });
});

describe('the sheet closes only on purpose', () => {
  it('a tap on the sheet’s own padding (target is the dialog, but inside its box) keeps it open', () => {
    const p = sheetPage();
    p.doc.dispatch('pointerdown', { target: p.dlg, clientX: 8, clientY: 500 });
    p.doc.dispatch('click', { target: p.dlg, clientX: 8, clientY: 500 });
    expect(p.dlg.open).toBe(true);
  });

  it('a tap that starts and ends on the backdrop closes it', () => {
    const p = sheetPage();
    p.doc.dispatch('pointerdown', { target: p.dlg, clientX: 100, clientY: 100 });
    p.doc.dispatch('click', { target: p.dlg, clientX: 100, clientY: 100 });
    expect(p.dlg.open).toBe(false);
  });

  it('a drag from inside the sheet out to the backdrop does not', () => {
    const p = sheetPage();
    p.doc.dispatch('pointerdown', { target: p.amount, clientX: 100, clientY: 500 });
    p.doc.dispatch('click', { target: p.dlg, clientX: 100, clientY: 100 });
    expect(p.dlg.open).toBe(true);
  });

  it('with something typed, it asks first: backdrop, the close button, Escape/back', () => {
    const p = sheetPage();
    p.doc.dispatch('input', { target: p.amount });
    p.answerConfirm = false;
    p.doc.dispatch('pointerdown', { target: p.dlg, clientX: 100, clientY: 100 });
    p.doc.dispatch('click', { target: p.dlg, clientX: 100, clientY: 100 });
    expect(p.confirms).toEqual(['Discard what you typed?']);
    expect(p.dlg.open).toBe(true);
    const closeBtn = p.dlg.querySelector('[data-close-sheet]')!;
    p.doc.dispatch('click', { target: closeBtn });
    expect(p.dlg.open).toBe(true);
    expect(p.doc.dispatch('cancel', { target: p.dlg }).defaultPrevented).toBe(true);
    p.answerConfirm = true;
    p.doc.dispatch('click', { target: closeBtn });
    expect(p.dlg.open).toBe(false);
    expect(p.confirms).toHaveLength(4);
  });

  it('untouched, or saved, it closes without asking', () => {
    const p = sheetPage();
    p.doc.dispatch('click', { target: p.dlg.querySelector('[data-close-sheet]') });
    expect(p.dlg.open).toBe(false);
    const q = sheetPage();
    q.doc.dispatch('input', { target: q.amount });
    q.doc.dispatch('closeSheet');
    expect(q.dlg.open).toBe(false);
    expect(q.confirms).toEqual([]);
  });

  it('a form back with its messages (400) still counts as typed; a fresh one (Save & add another) does not', () => {
    const p = sheetPage();
    const body = p.dlg.querySelector('#sheet-body');
    p.doc.dispatch('input', { target: p.amount });
    p.doc.dispatch('htmx:afterSwap', { detail: { target: body, xhr: { status: 400 } } });
    p.answerConfirm = false;
    p.doc.dispatch('click', { target: p.dlg.querySelector('[data-close-sheet]') });
    expect(p.confirms).toHaveLength(1);
    p.doc.dispatch('htmx:afterSwap', { detail: { target: body, xhr: { status: 200 } } });
    p.doc.dispatch('click', { target: p.dlg.querySelector('[data-close-sheet]') });
    expect(p.confirms).toHaveLength(1);
    expect(p.dlg.open).toBe(false);
  });
});

describe('a save that swaps nothing', () => {
  it('closes the sheet and does not open it again (a card paid from Home)', () => {
    const p = sheetPage();
    const body = p.dlg.querySelector('#sheet-body');
    p.doc.dispatch('input', { target: p.amount });
    p.doc.dispatch('closeSheet', {});
    expect(p.dlg.open).toBe(false);
    p.doc.dispatch('htmx:afterSwap', { detail: { target: body, xhr: { status: 200, getResponseHeader: (h: string) => (h === 'HX-Reswap' ? 'none' : null) } } });
    expect(p.dlg.open).toBe(false);
    // a normal answer still opens it
    p.doc.dispatch('htmx:afterSwap', { detail: { target: body, xhr: { status: 200, getResponseHeader: () => null } } });
    expect(p.dlg.open).toBe(true);
  });
});

describe('failures are never silent, and what was typed stays', () => {
  // in htmx:beforeSwap, detail.elt is the swap target (here the list behind the sheet)
  const target = (p: Page): FakeEl => p.doc.querySelector('main')!;
  const alertIn = (root: FakeEl): string => root.querySelector('[role="alert"]')?.textContent ?? '';

  it('offline: nothing is sent, and the sheet says so next to Save', () => {
    const p = sheetPage();
    p.nav.onLine = false;
    const e = p.doc.dispatch('htmx:beforeRequest', { detail: { elt: p.form, requestConfig: { verb: 'post' }, xhr: {} } });
    expect(e.defaultPrevented).toBe(true);
    expect(alertIn(p.form)).toContain("You're offline, so this wasn't saved");
    // the alert sits right above Save, and the form (with what was typed) is untouched
    const kids = p.form.children;
    expect(kids.indexOf(p.form.querySelector('.req-error')!)).toBe(kids.indexOf(p.save) - 1);
    expect(p.save.hasAttribute('disabled')).toBe(false);
  });

  it('a dropped connection or a timeout during a save shows a message; the next try clears it', () => {
    const p = sheetPage();
    p.doc.dispatch('htmx:sendError', { detail: { elt: p.form } });
    expect(alertIn(p.form)).toContain("Couldn't reach the app, so this wasn't saved");
    p.doc.dispatch('htmx:timeout', { detail: { elt: p.form } });
    expect(p.form.querySelectorAll('.req-error')).toHaveLength(1);
    expect(alertIn(p.form)).toContain('took too long');
    p.doc.dispatch('htmx:beforeRequest', { detail: { elt: p.form, requestConfig: { verb: 'post' }, xhr: {} } });
    expect(p.form.querySelectorAll('.req-error')).toHaveLength(0);
  });

  it('outside a sheet the message is a toast that stays until dismissed', () => {
    const p = sheetPage();
    p.dlg.open = false;
    const btn = el(p.doc, 'button', { 'hx-post': '/checkin' });
    p.doc.body.append(btn);
    p.doc.dispatch('htmx:sendError', { detail: { elt: btn } });
    const toast = p.doc.getElementById('toast')!;
    const msg = toast.querySelector('.toast-msg.toast-stay')!;
    expect(msg.getAttribute('role')).toBe('alert');
    expect(msg.textContent).toContain("Couldn't reach the app");
    p.doc.dispatch('click', { target: msg.querySelector('[data-toast-dismiss]') });
    expect(toast.querySelector('.toast-msg')).toBeNull();
  });

  it('page expired (CSRF 403) or signed out: says so with a Reload button, never swaps the error page in', () => {
    const p = sheetPage();
    const page = '<main class="page" data-error-page data-reload>\n  <h1>Page expired</h1>\n  <p class="muted">This page expired.</p>';
    const d = { elt: target(p), requestConfig: { elt: p.form }, xhr: { status: 403 }, serverResponse: page, shouldSwap: false };
    p.doc.dispatch('htmx:beforeSwap', { detail: d });
    expect(d.shouldSwap).toBe(false);
    expect(alertIn(p.form)).toContain('expired or you were signed out');
    const reload = p.form.querySelector('[data-reload]')!;
    p.doc.dispatch('click', { target: reload });
    expect(p.reloads).toBe(1);
  });

  it('a 400 sheet with its validation messages is still swapped in; a 400 error page is not', () => {
    const p = sheetPage();
    const fragment = { elt: target(p), requestConfig: { elt: p.form }, xhr: { status: 400 }, serverResponse: '<form class="sheet-form">…</form>', shouldSwap: true };
    p.doc.dispatch('htmx:beforeSwap', { detail: fragment });
    expect(fragment.shouldSwap).toBe(true);
    expect(p.form.querySelector('.req-error')).toBeNull();
    const errPage = { elt: target(p), requestConfig: { elt: p.form }, xhr: { status: 400 }, serverResponse: '<main class="page" data-error-page><h1>x</h1><p class="muted">Budgets are for spending categories only.</p>', shouldSwap: true };
    p.doc.dispatch('htmx:beforeSwap', { detail: errPage });
    expect(errPage.shouldSwap).toBe(false);
    expect(alertIn(p.form)).toBe('Budgets are for spending categories only.');
  });

  it('a server error shows the server’s own words; an answer with no page says what happened', () => {
    const p = sheetPage();
    p.doc.dispatch('htmx:beforeSwap', { detail: { elt: target(p), requestConfig: { elt: p.form }, xhr: { status: 500 }, shouldSwap: false,
      serverResponse: '<main class="page" data-error-page><h1>Something went wrong</h1><p class="muted">Something went wrong on our side. Try again in a moment.</p>' } });
    expect(alertIn(p.form)).toBe('Something went wrong on our side. Try again in a moment.');
    p.doc.dispatch('htmx:beforeSwap', { detail: { elt: target(p), requestConfig: { elt: p.form }, xhr: { status: 502 }, shouldSwap: false, serverResponse: 'Bad gateway' } });
    expect(alertIn(p.form)).toContain('error 502');
  });

  it('offline or unreachable while only opening something (GET): says it could not be opened, not "wasn\'t saved"', () => {
    const p = sheetPage();
    p.dlg.open = false;
    const add = el(p.doc, 'a', { 'hx-get': '/add' });
    p.doc.body.append(add);
    p.nav.onLine = false;
    const e = p.doc.dispatch('htmx:beforeRequest', { detail: { elt: add, requestConfig: { verb: 'get' } } });
    expect(e.defaultPrevented).toBe(true);
    const toast = p.doc.getElementById('toast')!;
    expect(toast.textContent).toContain("You're offline, so this couldn't be opened");
    expect(toast.textContent).not.toContain("wasn't saved");
    // search as you type: the same message isn't put up (and announced) again on every pause
    const first = toast.querySelector('.toast-msg');
    p.doc.dispatch('htmx:beforeRequest', { detail: { elt: add, requestConfig: { verb: 'get' } } });
    expect(toast.querySelector('.toast-msg')).toBe(first);
    p.nav.onLine = true;
    p.doc.dispatch('htmx:sendError', { detail: { elt: add, requestConfig: { verb: 'get' } } });
    expect(toast.textContent).toContain("Couldn't reach the app, so this couldn't be opened");
    // a save still says it wasn't saved
    p.doc.dispatch('htmx:sendError', { detail: { elt: add, requestConfig: { verb: 'post' } } });
    expect(toast.textContent).toContain("so this wasn't saved");
  });

  it('the hidden "refresh the numbers" loader fails quietly', () => {
    const p = sheetPage();
    p.dlg.open = false;
    const loader = el(p.doc, 'div', { 'data-refresh': '', hidden: '' });
    p.doc.body.append(loader);
    p.doc.dispatch('htmx:sendError', { detail: { elt: loader } });
    p.doc.dispatch('htmx:beforeSwap', { detail: { elt: target(p), requestConfig: { elt: loader }, xhr: { status: 500 }, shouldSwap: false, serverResponse: '' } });
    p.nav.onLine = false;
    p.doc.dispatch('htmx:beforeRequest', { detail: { elt: loader, requestConfig: { verb: 'get' } } });
    expect(p.doc.getElementById('toast')!.children).toHaveLength(0);
  });
});

describe('coming back to the app', () => {
  const today = (): string => new Date().toISOString().slice(0, 10);
  function homePage(shownDay: string): Page {
    const p = loadPage((doc) => {
      doc.body.setAttribute('data-today', shownDay);
      doc.body.setAttribute('data-tz', 'UTC');
      doc.body.append(el(doc, 'dialog', { id: 'sheet' }, el(doc, 'div', { id: 'sheet-body' })), el(doc, 'div', { hidden: '', 'data-refresh': '' }));
    });
    return p;
  }
  const hideFor = (p: Page, ms: number): void => {
    p.doc.visibilityState = 'hidden';
    p.doc.dispatch('visibilitychange');
    p.clock.now += ms;
    p.doc.visibilityState = 'visible';
    p.doc.dispatch('visibilitychange');
  };

  it('over a minute hidden: the numbers are refreshed (same day)', () => {
    const p = homePage(today());
    p.clock.now = Date.now();
    hideFor(p, 30_000);
    expect(p.triggered).toEqual([]);
    hideFor(p, 61_000);
    expect(p.triggered).toEqual(['entriesChanged']);
    expect(p.reloads).toBe(0);
  });

  it('the day changed: the whole page is reloaded', () => {
    const p = homePage('2000-01-01');
    hideFor(p, 1_000);
    expect(p.reloads).toBe(1);
  });

  it('never while a sheet is open or something was typed on the page', () => {
    const p = homePage('2000-01-01');
    (p.doc.getElementById('sheet') as FakeEl).showModal();
    hideFor(p, 120_000);
    expect(p.reloads).toBe(0);
    (p.doc.getElementById('sheet') as FakeEl).open = false;
    const input = el(p.doc, 'input', { name: 'currency' });
    p.doc.body.append(el(p.doc, 'form', { method: 'post' }, input));
    p.doc.dispatch('input', { target: input });
    hideFor(p, 120_000);
    expect(p.reloads).toBe(0);
  });

  it('a page form that was saved stops holding the refresh back (the Budgets limit editor)', () => {
    const p = homePage(today());
    p.clock.now = Date.now();
    const input = el(p.doc, 'input', { name: 'limit' });
    const form = el(p.doc, 'form', { method: 'post', 'hx-post': '/budgets' }, input);
    p.doc.body.append(form);
    p.doc.dispatch('input', { target: input });
    hideFor(p, 120_000);
    expect(p.triggered).toEqual([]); // typed, not saved: left alone
    // a failed save keeps it held
    p.doc.dispatch('htmx:afterRequest', { detail: { elt: form, xhr: { status: 400 }, requestConfig: { verb: 'post' } } });
    hideFor(p, 120_000);
    expect(p.triggered).toEqual([]);
    p.doc.dispatch('htmx:afterRequest', { detail: { elt: form, xhr: { status: 200 }, requestConfig: { verb: 'post' } } });
    hideFor(p, 120_000);
    expect(p.triggered).toEqual(['entriesChanged']);
    // typed again, then the form is swapped out of the page: nothing left to lose
    const input2 = el(p.doc, 'input', { name: 'limit' });
    const form2 = el(p.doc, 'form', { method: 'post' }, input2);
    p.doc.body.append(form2);
    p.doc.dispatch('input', { target: input2 });
    hideFor(p, 120_000);
    expect(p.triggered).toEqual(['entriesChanged']);
    form2.remove();
    hideFor(p, 120_000);
    expect(p.triggered).toEqual(['entriesChanged', 'entriesChanged']);
  });

  it('back/forward cache restore checks too', () => {
    const p = homePage('2000-01-01');
    p.dispatchWindow('pagehide');
    p.dispatchWindow('pageshow', { persisted: true });
    expect(p.reloads).toBe(1);
  });

  it('pull-to-refresh is allowed on the page; a sheet keeps its scroll to itself', () => {
    const htmlRule = /\nhtml \{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(htmlRule).not.toContain('overscroll-behavior');
    expect(css).toContain('html:has(dialog[open]) { overscroll-behavior: none; }');
    expect(css).toMatch(/dialog\.sheet \{[^}]*overscroll-behavior: contain/);
  });
});

describe('Undo', () => {
  it('the toast stays about 10 s (reduced motion too), and waits while touched or focused', () => {
    expect(css).toContain('toast-out 250ms ease-in 9.75s forwards');
    expect(css).toContain('.toast-msg { animation: toast-fade 1ms linear 10s forwards; }');
    expect(css).toContain('.toast-msg:focus-within, .toast-msg.held { animation-play-state: paused; }');
    const p = sheetPage();
    const msg = el(p.doc, 'div', { class: 'toast-msg' }, el(p.doc, 'button', { class: 'toast-btn' }));
    p.doc.getElementById('toast')!.append(msg);
    p.doc.dispatch('pointerdown', { target: msg.querySelector('.toast-btn') });
    expect(msg.classList.contains('held')).toBe(true);
    p.doc.dispatch('pointerup', { target: msg });
    expect(msg.classList.contains('held')).toBe(false);
  });

  it('the toast is a live region, and focus moves to Undo when the deleted row took it away', () => {
    const p = sheetPage();
    const undo = el(p.doc, 'button', { class: 'toast-btn' });
    p.doc.getElementById('toast')!.append(el(p.doc, 'div', { class: 'toast-msg' }, undo));
    p.doc.dispatch('closeSheet');
    p.runTimers(100);
    expect(p.doc.activeElement).toBe(undo);
  });
});

// ---------- look and words ----------

function contrast(a: string, b: string): number {
  const lum = (h: string): number => {
    const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
}
const cssVar = (name: string): string => new RegExp(`--${name}: (#[0-9a-f]{6})`).exec(css)?.[1] ?? '';

describe('contrast and native feel', () => {
  it('white button text meets 4.5:1 on the fill, pressed and hovered', () => {
    expect(contrast('#ffffff', cssVar('accent-fill'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#ffffff', cssVar('accent-press'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#ffffff', /\.btn-primary:hover, \.fab:hover \{ background: (#[0-9a-f]{6})/.exec(css)![1]!)).toBeGreaterThanOrEqual(4.5);
    expect(css).toContain('.btn-primary { background: var(--accent-fill); color: #fff; }');
    expect(css).toMatch(/\.fab \{[^}]*background: var\(--accent-fill\); color: #fff;/);
    expect(contrast(cssVar('accent'), '#7f77dd')).toBe(1); // the brand purple itself stays for borders
  });

  it('accent-coloured text is the lighter purple (≥ 4.5:1 on every surface)', () => {
    for (const bg of ['#121212', '#1e1e1e', '#272727', '#2b2946']) expect(contrast(cssVar('accent-text'), bg)).toBeGreaterThanOrEqual(4.5);
    expect(css).not.toMatch(/[^-]color: var\(--accent\)/);
  });

  it('hover only where there is a mouse; every button and the Add button press visibly', () => {
    const block = css.indexOf('@media (hover: hover) and (pointer: fine) {');
    const end = css.indexOf('\n}', block);
    const outside = (css.slice(0, block) + css.slice(end)).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(outside).not.toMatch(/:hover/);
    expect(css).toMatch(/\.btn:active, \.icon-btn:active \{ transform: scale\(0\.97\); \}/);
    expect(css).toContain('.fab:active { transform: scale(0.96); background: var(--accent-press); }');
  });

  it('zoom stays allowed and htmx gives up after 30 s instead of hanging', async () => {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    const html = (await t.get('/')).text;
    expect(html).not.toContain('user-scalable');
    expect(html).not.toContain('maximum-scale');
    expect(html).toContain('"timeout":30000');
    expect(html).toMatch(/<script src="\/lib\.js\?v=[0-9a-f]{8}" defer><\/script>\n  <script src="\/app\.js\?v=[0-9a-f]{8}" defer><\/script>/);
  });
});

describe('server pieces the browser relies on', () => {
  it('signed-in pages carry the person’s own day and zone; the refresher is marked', async () => {
    const at = Date.parse('2026-12-23T03:30:00Z'); // still the 22nd in New York
    const ctx = makeApp({ TZ: 'America/New_York' }, undefined, () => at);
    const t = await signInAs(ctx, USERNAME, PASSWORD);
    const html = (await t.get('/')).text;
    expect(html).toMatch(/<body [^>]*data-today="2026-12-22" data-tz="America\/New_York">/);
    expect(html).toContain('<div hidden data-refresh hx-get="/"');
    createAuthRepo(ctx.db).setPreferences(ctx.userId, { currency: 'EUR', timeZone: 'Europe/Paris' });
    expect((await t.get('/')).text).toMatch(/data-today="2026-12-23" data-tz="Europe\/Paris"/);
    expect((await request(ctx.app).get('/login')).text).not.toContain('data-today');
  });

  it('error pages are marked; the expired-page one asks for a reload', async () => {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    const expired = await request(t.app).post('/entries').set('Cookie', t.cookie).set('HX-Request', 'true').type('form').send({ _csrf: 'nope' });
    expect(expired.status).toBe(403);
    expect(expired.text).toContain('<main class="page" data-error-page data-reload>');
    const missing = await t.get('/nowhere', true);
    expect(missing.status).toBe(404);
    expect(missing.text).toContain('<main class="page" data-error-page>');
  });
});

describe('asking before what can’t be undone', () => {
  async function setup() {
    const ctx = makeApp();
    const t = await signInAs(ctx, USERNAME, PASSWORD);
    const repo = createRepo(ctx.db, ctx.userId);
    return { t, repo, ctx };
  }
  function saving(repo: Repo): number {
    const today = new Date().toISOString().slice(0, 10);
    const a = repo.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 10_000 }, today);
    if (!a.ok) throw new Error('account');
    const g = repo.createGoal({ kind: 'save', accountId: a.id, name: 'Emergency fund', targetCents: 500_000, byMonth: null }, today);
    if (!g.ok) throw new Error('goal');
    return g.id;
  }

  it('a savings goal: the edit sheet links to a question; deleting needs the second tap', async () => {
    const { t, repo, ctx } = await setup();
    const id = saving(repo);
    const edit = (await t.get(`/savings/goals/${id}/edit`, true)).text;
    expect(edit).toContain(`hx-get="/savings/goals/${id}/delete" hx-target="#sheet-body">Delete this goal</a>`);
    expect(edit).not.toContain(`hx-post="/savings/goals/${id}/delete"`);
    const ask = (await t.get(`/savings/goals/${id}/delete`, true)).text;
    expect(ask).toContain('Delete “Emergency fund”?');
    expect(ask).toContain("HYSA and the money in it stay as they are. Its goal badges go too. This can't be undone.");
    expect(ask).toContain(`hx-post="/savings/goals/${id}/delete"`);
    expect(ask).toContain(`href="/savings/goals/${id}/edit" hx-get="/savings/goals/${id}/edit" hx-target="#sheet-body">Keep it</a>`);
    expect((await t.get(`/savings/goals/${id}/delete`)).text).toContain('Delete goal'); // without JavaScript: a page
    expect(ctx.db.prepare('SELECT COUNT(*) FROM goals').pluck().get()).toBe(1);
    expect((await t.post(`/savings/goals/${id}/delete`, {})).status).toBe(303);
    expect(ctx.db.prepare('SELECT COUNT(*) FROM goals').pluck().get()).toBe(0);
  });

  it('someone else’s goal: not found', async () => {
    const { ctx, repo } = await setup();
    const id = saving(repo);
    addUser(ctx.db, 'sam');
    const sam = await signInAs(ctx, 'sam', PASSWORD);
    expect((await sam.get(`/savings/goals/${id}/delete`)).status).toBe(404);
  });

  it('a shared goal: the creator is asked (naming who it goes for); nobody else gets the question', async () => {
    const { t, ctx } = await setup();
    const benId = addUser(ctx.db, 'ben', PASSWORD, 'Ben');
    const hh = createHouseholdRepo(ctx.db);
    const r = hh.create(ctx.userId, { name: 'Roof', targetCents: 100_000, byMonth: null }, null);
    if (!r.ok) throw new Error('goal');
    const today = new Date().toISOString().slice(0, 10);
    const benRepo = createRepo(ctx.db, benId);
    const acct = benRepo.createAccount({ name: 'Ben savings', kind: 'savings', openingCents: 1_000 }, today);
    if (!acct.ok) throw new Error('acct');
    expect(hh.join(benId, r.id, acct.id)).toBe('ok');
    const edit = (await t.get(`/savings/shared/${r.id}/edit`, true)).text;
    expect(edit).toContain(`hx-get="/savings/shared/${r.id}/archive"`);
    expect(edit).not.toContain(`hx-post="/savings/shared/${r.id}/archive"`);
    const ask = (await t.get(`/savings/shared/${r.id}/archive`, true)).text;
    expect(ask).toContain('Remove “Roof” for everyone?');
    expect(ask).toContain('It disappears for everyone in it (Ben)');
    const ben = await signInAs(ctx, 'ben', PASSWORD);
    expect((await ben.get(`/savings/shared/${r.id}/archive`)).status).toBe(403);
  });

  it('a payoff goal on a card', async () => {
    const { t, repo } = await setup();
    const today = new Date().toISOString().slice(0, 10);
    const card = repo.createAccount({ name: 'Visa', kind: 'card', openingCents: 50_000 }, today);
    if (!card.ok) throw new Error('card');
    expect((await t.post(`/savings/debts/${card.id}/goal`, { name: '', byMonth: '' })).status).toBe(303);
    const sheet = (await t.get(`/savings/debts/${card.id}/goal`, true)).text;
    expect(sheet).toContain(`hx-get="/savings/debts/${card.id}/goal/delete"`);
    const ask = (await t.get(`/savings/debts/${card.id}/goal/delete`, true)).text;
    expect(ask).toContain('Delete the payoff goal?');
    expect(ask).toContain('Visa and its payments stay as they are.');
    expect((await t.get(`/savings/debts/${card.id + 999}/goal/delete`)).status).toBe(404);
  });

  it('Delete sits apart from Save on the entry and savings sheets', () => {
    for (const f of ['entry-form', 'saving-move-form']) {
      expect(readFileSync(`views/partials/${f}.ejs`, 'utf8')).toContain('class="btn btn-danger btn-apart"');
    }
    expect(css).toContain('.btn.btn-apart, .sheet-form .btn.btn-apart { margin-top: 28px; }');
  });
});

describe('plain words', () => {
  it('Progress: "Missed days covered", not "Freezes"; imports don’t count either', async () => {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    const html = (await t.get('/progress')).text;
    expect(html).toContain('<small>Missed days covered</small><strong>2 of 2 left</strong>');
    expect(html).not.toMatch(/[Ff]reeze/);
    expect(html).toContain("Repeating entries and bank imports don't count");
  });

  it('savings speak of a yearly interest rate, not APY', async () => {
    const ctx = makeApp();
    const t = await signInAs(ctx, USERNAME, PASSWORD);
    const form = (await t.get('/savings/accounts/new', true)).text;
    expect(form).toContain('Yearly interest rate (optional)');
    expect(form).toContain('Banks call it APY, AER or annual rate.');
    const today = new Date().toISOString().slice(0, 10);
    createRepo(ctx.db, ctx.userId).createAccount({ name: 'Plain', kind: 'savings', openingCents: 100 }, today);
    const page = (await t.get('/savings')).text;
    expect(page).toContain('no interest rate set');
    expect(page).not.toContain('APY');
  });

  it('Recap and Year use Home’s "Left over" and say "Put into savings"', async () => {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    for (const url of ['/recap', '/year']) {
      const html = (await t.get(url)).text;
      expect(html, url).toContain('<small>Left over</small>');
      expect(html, url).toContain('<small>Put into savings</small>');
      expect(html, url).not.toContain('<small>Saved</small>');
    }
    expect((await t.get('/')).text).toContain('<small>Left over</small>');
  });

  it('Bills calendar goes back where it was opened from', async () => {
    const t = await signInAs(makeApp(), USERNAME, PASSWORD);
    const back = (html: string): string => /<a class="back" href="([^"]*)">.*?<\/svg>([^<]*)<\/a>/.exec(html)?.slice(1).join(' ') ?? '';
    expect(back((await t.get('/bills')).text)).toBe('/more More');
    const fromHome = (await t.get('/bills?from=home')).text;
    expect(back(fromHome)).toBe('/ Home');
    expect(fromHome).toMatch(/href="\/bills\?month=\d{4}-\d{2}&amp;from=home"|href="\/bills\?month=\d{4}-\d{2}&from=home"/);
    expect(back((await t.get('/bills?from=recurring')).text)).toBe('/recurring Repeating entries');
    expect(back((await t.get('/bills?from=https://evil.example')).text)).toBe('/more More');
  });
});
