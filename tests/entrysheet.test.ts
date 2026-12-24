// The Add/Edit entry sheet (2026-12-24): Save always in view, Today / Yesterday beside the
// date, and the card ("Paid with") remembered by "Save & add another" and by favorites.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createRepo, type Repo } from '../src/db/repo.js';
import { el, loadPage, type FakeDocument, type FakeEl, type Page } from './fakedom.js';
import { PASSWORD, USERNAME, addUser, makeApp, signInAs } from './helpers.js';

const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
const T0 = Date.parse('2026-03-20T15:00:00Z'); // 2026-03-20 in America/New_York

async function twoPeople() {
  const ctx = makeApp({}, undefined, () => T0);
  addUser(ctx.db, 'sam');
  const me = await signInAs(ctx, USERNAME, PASSWORD);
  const myRepo = createRepo(ctx.db, ctx.userId);
  const samId = (ctx.db.prepare("SELECT id FROM users WHERE username = 'sam'").get() as { id: number }).id;
  return { ...ctx, me, myRepo, samRepo: createRepo(ctx.db, samId) };
}

const cat = (r: Repo, name: string): number => r.listCategories().find((c) => c.name === name)!.id;
function card(r: Repo, name: string): number {
  const res = r.createAccount({ name, kind: 'card', openingCents: 0 }, '2026-03-01');
  if (!res.ok) throw new Error(res.error);
  return res.id;
}
const good = (r: Repo, over: Record<string, string> = {}) => ({
  type: 'expense', amount: '12.50', date: '2026-03-14', categoryId: String(cat(r, 'Groceries')), note: 'Milk', month: '2026-03', ...over,
});
/** The <select name="accountId"> option that is selected, or '' for Cash or debit. */
const pickedCard = (html: string): string => {
  const sel = /<select id="entry-card"[\s\S]*?<\/select>/.exec(html)?.[0] ?? '';
  return /<option value="(\d*)" selected/.exec(sel)?.[1] ?? '';
};

// ---------- Save always in view ----------

describe('the sticky Save footer', () => {
  it('holds only Save; "Save & add another" and Delete stay outside it, below', async () => {
    const h = await twoPeople();
    const add = (await h.me.get('/add', true)).text;
    const foot = /<div class="sheet-foot">([\s\S]*?)<\/div>/.exec(add)?.[1] ?? '';
    expect(foot).toContain('class="btn btn-primary">Save</button>');
    expect(foot).not.toContain('add another'); // a second full-height button would eat the screen above the keyboard
    expect(add.indexOf('Save &amp; add another')).toBeGreaterThan(add.indexOf('class="sheet-foot"'));
    const id = h.myRepo.createEntry({ date: '2026-03-14', amountCents: 500, categoryId: cat(h.myRepo, 'Groceries'), note: '' });
    const edit = (await h.me.get(`/entries/${id}/edit?month=2026-03`, true)).text;
    const editFoot = /<div class="sheet-foot">([\s\S]*?)<\/div>/.exec(edit)?.[1] ?? '';
    expect(editFoot).toContain('>Save</button>');
    expect(editFoot).not.toContain('add another');
    expect(editFoot).not.toContain('Delete');
    expect(edit.indexOf('Delete entry')).toBeGreaterThan(edit.indexOf('class="sheet-foot"'));
    expect(add).not.toMatch(/\sstyle=|\son[a-z]+=/);
  });

  it('is sticky at the bottom, over a fade, clear of the home indicator and of the tab bar', () => {
    const rule = /\n\.sheet-foot \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/position: sticky;\s*bottom: 0/);
    expect(rule).toContain('env(safe-area-inset-bottom');
    expect(rule).toMatch(/linear-gradient\(transparent, var\(--surface\)/);
    expect(css).toMatch(/\.sheet-page \.sheet-foot \{[^}]*bottom: calc\(64px \+ env\(safe-area-inset-bottom/);
    // fields scrolled into view stop above it
    expect(css).toMatch(/dialog\.sheet:has\(\.sheet-foot\) \{ scroll-padding-bottom/);
  });

  it('goes back into the flow on a short screen (keyboard up), so the fields keep the room', () => {
    const short = /@media \(max-height: 520px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(short).toMatch(/\.sheet-foot[^{]*\{ position: static;/);
    expect(short).toMatch(/scroll-padding-bottom: 0/);
  });
});

// ---------- Today / Yesterday ----------

describe('shiftDay (the day before, on the date alone)', () => {
  const lib = loadPage(() => {}, true).window.moneyLib as unknown as { shiftDay(d: string, n: number): string | null };
  it.each([
    ['2026-03-20', -1, '2026-03-19'],
    ['2026-03-01', -1, '2026-02-28'],
    ['2028-03-01', -1, '2028-02-29'], // leap year
    ['2027-01-01', -1, '2026-12-31'], // year end
    ['2026-11-01', -1, '2026-10-31'], // the night US clocks go back
    ['2026-03-09', -1, '2026-03-08'], // and forward
    ['2026-12-31', 1, '2027-01-01'],
    ['2026-03-20', 0, '2026-03-20'],
  ])('%s %+d → %s', (d, n, want) => {
    expect(lib.shiftDay(d, n)).toBe(want);
  });
  it.each(['', '2026-02-30', '2026-13-01', '20260320', 'today', '2026-3-1'])('refuses %j', (d) => {
    expect(lib.shiftDay(d, -1)).toBeNull();
  });
});

describe('Today / Yesterday buttons', () => {
  it('are in the form, hidden until the script shows them', async () => {
    const h = await twoPeople();
    const html = (await h.me.get('/add', true)).text;
    expect(html).toMatch(/<div class="date-quick" data-date-quick hidden>/);
    expect(html).toMatch(/<button type="button" class="day-chip" data-date-shift="0">Today<\/button>/);
    expect(html).toMatch(/<button type="button" class="day-chip" data-date-shift="-1">Yesterday<\/button>/);
    expect(css).toMatch(/\.day-chip \{[^}]*min-height: 44px[^}]*font-size: 16px/);
    // plain buttons that set the date (not toggles): picked shows by a class, taps give feedback
    expect(html).not.toMatch(/data-date-shift="[^"]*" aria-pressed/);
    expect(css).toMatch(/\.day-chip\.on \{ border-color: var\(--accent\)/);
    expect(css).toMatch(/\.day-chip:active \{ transform: scale\(0\.97\); \}/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\n(?:  [^\n]*\n)*  [^\n]*\.day-chip:active \{ transform: none; \}/);
  });

  type P = Page & { date: FakeEl; today: FakeEl; yday: FakeEl; box: FakeEl; dlg: FakeEl };
  function page(value: string, dataToday: string | null = '2026-03-01'): P {
    let parts: Omit<P, keyof Page> | undefined;
    const p = loadPage((doc: FakeDocument) => {
      if (dataToday) doc.body.setAttribute('data-today', dataToday);
      const date = el(doc, 'input', { type: 'date', name: 'date' });
      date.value = value;
      const today = el(doc, 'button', { type: 'button', 'data-date-shift': '0' });
      const yday = el(doc, 'button', { type: 'button', 'data-date-shift': '-1' });
      const box = el(doc, 'div', { 'data-date-quick': '', hidden: '' }, today, yday);
      const form = el(doc, 'form', { method: 'post', 'hx-post': '/entries' }, date, box);
      const dlg = el(doc, 'dialog', { id: 'sheet' }, el(doc, 'div', { id: 'sheet-body' }, form));
      doc.body.append(dlg);
      dlg.showModal();
      parts = { date, today, yday, box, dlg };
    });
    return Object.assign(p, parts!);
  }

  it('show up with the one matching the date pressed', () => {
    const p = page('2026-03-01');
    expect(p.box.hidden).toBe(false);
    expect(p.today.classList.contains('on')).toBe(true);
    expect(p.yday.classList.contains('on')).toBe(false);
  });

  it('stay hidden when the page has no day to go by', () => {
    expect(page('2026-03-01', null).box.hidden).toBe(true);
  });

  it('Yesterday sets the day before (across the month end), and closing then asks first', () => {
    const p = page('2026-03-01');
    p.doc.dispatch('click', { target: p.yday });
    expect(p.date.value).toBe('2026-02-28');
    expect(p.yday.classList.contains('on')).toBe(true);
    expect(p.today.classList.contains('on')).toBe(false);
    p.answerConfirm = false;
    expect(p.doc.dispatch('cancel', { target: p.dlg }).defaultPrevented).toBe(true);
    expect(p.confirms).toEqual(['Discard what you typed?']);
  });

  it('tapping the day already set changes nothing (closing doesn\'t ask)', () => {
    const p = page('2026-03-01');
    p.doc.dispatch('click', { target: p.today });
    expect(p.doc.dispatch('cancel', { target: p.dlg }).defaultPrevented).toBe(false);
    expect(p.confirms).toEqual([]);
  });

  it('a date picked by hand updates which one is pressed', () => {
    const p = page('2026-03-01');
    p.date.value = '2026-02-28';
    p.doc.dispatch('change', { target: p.date });
    expect(p.yday.classList.contains('on')).toBe(true);
    p.date.value = '2026-02-10';
    p.doc.dispatch('input', { target: p.date });
    expect(p.today.classList.contains('on')).toBe(false);
    expect(p.yday.classList.contains('on')).toBe(false);
  });

  it('a form swapped into the sheet (Save & add another) gets them too', () => {
    const p = page('2026-03-01');
    const body = p.doc.getElementById('sheet-body')!;
    const date = el(p.doc, 'input', { type: 'date', name: 'date' });
    date.value = '2026-02-28';
    const yday = el(p.doc, 'button', { type: 'button', 'data-date-shift': '-1' });
    const box = el(p.doc, 'div', { 'data-date-quick': '', hidden: '' }, yday);
    body.replaceChildren(el(p.doc, 'form', { method: 'post' }, date, box));
    p.doc.dispatch('htmx:afterSwap', { detail: { target: body } });
    expect(box.hidden).toBe(false);
    expect(yday.classList.contains('on')).toBe(true);
  });
});

// ---------- the card is remembered ----------

describe('Save & add another keeps the card', () => {
  it('with htmx: the next form has the same card picked', async () => {
    const h = await twoPeople();
    const visa = card(h.myRepo, 'Visa');
    card(h.myRepo, 'Amex');
    const res = await h.me.post('/entries', { ...good(h.myRepo), accountId: String(visa), another: '1' }, true);
    expect(res.status).toBe(200);
    expect(pickedCard(res.text)).toBe(String(visa));
    // cash or debit stays cash or debit
    const cash = await h.me.post('/entries', { ...good(h.myRepo), accountId: '', another: '1' }, true);
    expect(pickedCard(cash.text)).toBe('');
  });

  it('without JavaScript: from the saved entry, only while that card is still open', async () => {
    const h = await twoPeople();
    const visa = card(h.myRepo, 'Visa');
    const plain = await h.me.post('/entries', { ...good(h.myRepo), accountId: String(visa), another: '1' });
    expect(plain.status).toBe(303);
    const loc = plain.headers['location'] as string;
    expect(loc).not.toContain('account');
    expect(pickedCard((await h.me.get(loc)).text)).toBe(String(visa));
    h.myRepo.setAccountArchived(visa, true);
    expect((await h.me.get(loc)).text).not.toContain('id="entry-card"'); // no open card left: no picker
  });

  it('a brand-new blank entry never has a card picked', async () => {
    const h = await twoPeople();
    const visa = card(h.myRepo, 'Visa');
    h.myRepo.createEntry({ date: '2026-03-14', amountCents: 500, categoryId: cat(h.myRepo, 'Groceries'), note: '', accountId: visa });
    expect(pickedCard((await h.me.get('/add', true)).text)).toBe('');
    expect(pickedCard((await h.me.get('/entries/new?month=2026-03', true)).text)).toBe('');
  });
});

describe('favorites remember the card', () => {
  const thrice = (r: Repo, accountId: number | null, note = 'Coffee', kind: 'expense' | 'income' = 'expense', name = 'Eating out'): void => {
    for (const d of ['2026-03-10', '2026-03-11', '2026-03-12']) {
      r.createEntry({ date: d, amountCents: 450, categoryId: cat(r, name), note, kind, accountId });
    }
  };

  it('one shortcut however it was paid, carrying the card used most often; only an open card of your own', async () => {
    const h = await twoPeople();
    const visa = card(h.myRepo, 'Visa');
    thrice(h.myRepo, visa);
    thrice(h.myRepo, null);
    h.myRepo.createEntry({ date: '2026-03-13', amountCents: 450, categoryId: cat(h.myRepo, 'Eating out'), note: 'Coffee', accountId: visa });
    expect(h.myRepo.favorites('2026-01-01')).toEqual([expect.objectContaining({ note: 'Coffee', accountId: visa, uses: 7 })]);
    const html = (await h.me.get('/add', true)).text;
    expect(html.match(/Coffee · \$4\.50/g)).toHaveLength(1); // never two chips that read the same
    h.myRepo.setAccountArchived(visa, true);
    // a hidden card is no longer offered: those entries count as cash or debit
    expect(h.myRepo.favorites('2026-01-01')).toEqual([expect.objectContaining({ accountId: null, uses: 7 })]);
  });

  it('2 cash + 2 card still make one shortcut; a tie goes to the one used last', async () => {
    const h = await twoPeople();
    const visa = card(h.myRepo, 'Visa');
    const coffee = (date: string, accountId: number | null): void => {
      h.myRepo.createEntry({ date, amountCents: 450, categoryId: cat(h.myRepo, 'Eating out'), note: 'Coffee', accountId });
    };
    coffee('2026-03-10', null);
    coffee('2026-03-11', visa);
    coffee('2026-03-12', null);
    coffee('2026-03-13', visa);
    // each half alone would be under 3 uses
    expect(h.myRepo.favorites('2026-01-01')).toEqual([expect.objectContaining({ accountId: visa, uses: 4 })]);
    coffee('2026-03-14', null);
    expect(h.myRepo.favorites('2026-01-01')).toEqual([expect.objectContaining({ accountId: null, uses: 5 })]);
  });

  it('income never carries a card', async () => {
    const h = await twoPeople();
    const chk = h.myRepo.createAccount({ name: 'Checking', kind: 'checking', openingCents: 0 }, '2026-03-01');
    if (!chk.ok) throw new Error(chk.error);
    thrice(h.myRepo, chk.id, 'Pay', 'income', 'Salary');
    expect(h.myRepo.favorites('2026-01-01')).toEqual([expect.objectContaining({ kind: 'income', accountId: null })]);
  });

  it('the button carries it; another person never sees it', async () => {
    const h = await twoPeople();
    const visa = card(h.myRepo, 'Visa');
    thrice(h.myRepo, visa);
    const html = (await h.me.get('/add', true)).text;
    expect(html).toContain(`data-fav-account="${visa}"`);
    expect(pickedCard(html)).toBe(''); // a favorite isn't picked until it's tapped
    expect(h.samRepo.favorites('2026-01-01')).toEqual([]);
  });

  function favPage(account: string): Page & { select: FakeEl; fav: FakeEl } {
    let parts: { select: FakeEl; fav: FakeEl } | undefined;
    const p = loadPage((doc) => {
      const opt = (v: string): FakeEl => {
        const o = el(doc, 'option', { value: v });
        o.value = v;
        return o;
      };
      const select = el(doc, 'select', { name: 'accountId' }, opt(''), opt('7'), opt('9'));
      select.value = '9';
      const fav = el(doc, 'button', { type: 'button', 'data-fav-type': 'expense', 'data-fav-cat': '3', 'data-fav-amount': '4.50', 'data-fav-note': 'Coffee', 'data-fav-account': account });
      const form = el(doc, 'form', { method: 'post' }, fav, el(doc, 'input', { name: 'amount' }), el(doc, 'input', { name: 'note' }), select);
      doc.body.append(form);
      parts = { select, fav };
    });
    return Object.assign(p, parts!);
  }

  it('tapping it picks the card, or Cash or debit', () => {
    const p = favPage('7');
    p.doc.dispatch('click', { target: p.fav });
    expect(p.select.value).toBe('7');
    const cash = favPage('');
    cash.doc.dispatch('click', { target: cash.fav });
    expect(cash.select.value).toBe('');
    const gone = favPage('42'); // not on offer any more
    gone.doc.dispatch('click', { target: gone.fav });
    expect(gone.select.value).toBe('');
  });
});
