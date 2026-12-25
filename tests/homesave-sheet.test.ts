// The sheet opens on the tap (2026-12-25): a placeholder while its content comes, replaced on
// swap, closed again when nothing comes; and a save over Home that swaps Home's view keeps the
// sheet closed, the chart readable and focus on the row that opened it.
import { describe, expect, it } from 'vitest';
import { el, loadPage, type FakeDocument, type FakeEl, type Page } from './fakedom.js';

interface Parts { dlg: FakeEl; body: FakeEl; fab: FakeEl; row: FakeEl; plain: FakeEl; view: FakeEl; main: FakeEl }

function homePage(): Page & Parts {
  let parts: Parts | undefined;
  const page = loadPage((doc: FakeDocument) => {
    const row = el(doc, 'a', { class: 'hrow', href: '/savings/debts/5?from=home', 'hx-get': '/savings/debts/5?from=home', 'hx-target': '#sheet-body', 'data-sheet-title': 'Visa' });
    const view = el(doc, 'div', { id: 'home-view' }, row);
    const main = el(doc, 'main', { class: 'page' }, view);
    const fab = el(doc, 'a', { class: 'fab', href: '/add?back=%2F', 'hx-get': '/add?back=%2F', 'hx-target': '#sheet-body', 'data-sheet-title': 'Add entry' });
    const plain = el(doc, 'a', { href: '/bills', 'hx-get': '/bills', 'hx-target': '#sheet-body' });
    const body = el(doc, 'div', { id: 'sheet-body' });
    const dlg = el(doc, 'dialog', { id: 'sheet', class: 'sheet' }, body);
    doc.body.append(main, fab, plain, dlg, el(doc, 'div', { id: 'toast', role: 'status' }));
    parts = { dlg, body, fab, row, plain, view, main };
  });
  return Object.assign(page, parts!);
}

const getInto = (p: Page & Parts, elt: FakeEl, xhr: Record<string, unknown> = {}) =>
  p.doc.dispatch('htmx:beforeRequest', { detail: { elt, target: p.body, requestConfig: { verb: 'get', target: p.body }, xhr } });

/** What htmx does with the sheet's content: swap it in, then afterSwap and afterRequest. */
function answer(p: Page & Parts, elt: FakeEl, xhr: Record<string, unknown>, content: FakeEl): void {
  const before = p.doc.dispatch('htmx:beforeSwap', { detail: { elt: p.body, requestConfig: { elt }, xhr, shouldSwap: true } });
  if ((before.detail as { shouldSwap: boolean }).shouldSwap) {
    p.body.replaceChildren(content);
    p.doc.dispatch('htmx:afterSwap', { detail: { target: p.body, xhr } });
  }
  p.doc.dispatch('htmx:afterRequest', { detail: { elt, xhr, requestConfig: { verb: 'get' } } });
}

const form = (p: Page): { form: FakeEl; amount: FakeEl; close: FakeEl } => {
  const amount = el(p.doc, 'input', { name: 'amount', autofocus: '' });
  const close = el(p.doc, 'a', { 'data-close-sheet': '', href: '/' });
  return { form: el(p.doc, 'form', { method: 'post', 'hx-post': '/entries' }, close, amount), amount, close };
};

describe('the sheet opens on the tap', () => {
  it('with the trigger\'s title and a pulsing placeholder, replaced by the answer', () => {
    const p = homePage();
    const xhr = { status: 200, getResponseHeader: () => null };
    getInto(p, p.fab, xhr);
    expect(p.dlg.open).toBe(true);
    expect(p.body.querySelector('.sheet-loading h2')?.textContent).toBe('Add entry');
    expect(p.body.querySelector('.sheet-loading')?.getAttribute('aria-busy')).toBe('true');
    expect(p.body.querySelectorAll('.skel')).toHaveLength(3);
    expect(p.body.querySelector('[data-close-sheet]')).not.toBeNull();
    const f = form(p);
    answer(p, p.fab, xhr, f.form);
    expect(p.dlg.open).toBe(true);
    expect(p.body.querySelector('.sheet-loading')).toBeNull();
    expect(p.doc.activeElement).toBe(f.amount); // the amount, as a freshly opened sheet
  });

  it('says "Loading…" when the trigger has no title', () => {
    const p = homePage();
    getInto(p, p.plain, {});
    expect(p.body.querySelector('h2')?.textContent).toBe('Loading…');
  });

  it('the dirty-form guard still asks once the form is in', () => {
    const p = homePage();
    const xhr = { status: 200 };
    getInto(p, p.fab, xhr);
    const f = form(p);
    answer(p, p.fab, xhr, f.form);
    p.doc.dispatch('input', { target: f.amount });
    p.answerConfirm = false;
    p.doc.dispatch('click', { target: f.close });
    expect(p.confirms).toEqual(['Discard what you typed?']);
    expect(p.dlg.open).toBe(true);
  });

  it('closes again when nothing comes (an error page, offline after sending, swap nothing)', () => {
    const p = homePage();
    const xhr = { status: 500 };
    getInto(p, p.row, xhr);
    expect(p.dlg.open).toBe(true);
    p.doc.dispatch('htmx:beforeSwap', { detail: { elt: p.body, requestConfig: { elt: p.row }, xhr, shouldSwap: false, serverResponse: '' } });
    p.doc.dispatch('htmx:afterRequest', { detail: { elt: p.row, xhr, requestConfig: { verb: 'get' } } });
    expect(p.dlg.open).toBe(false);
    expect(p.body.children).toHaveLength(0);
    expect(p.doc.getElementById('toast')!.textContent).toContain('error 500'); // the toast, not hidden behind the sheet
  });

  it('closed before the answer comes: the request is dropped and the sheet stays closed', () => {
    const p = homePage();
    let aborted = 0;
    const xhr = { status: 200, abort: () => { aborted++; } };
    getInto(p, p.fab, xhr);
    p.doc.dispatch('click', { target: p.body.querySelector('[data-close-sheet]') });
    expect(p.dlg.open).toBe(false);
    expect(p.confirms).toEqual([]); // nothing was typed
    expect(aborted).toBe(1);
    answer(p, p.fab, xhr, form(p).form); // it came anyway
    expect(p.dlg.open).toBe(false);
    expect(p.body.children).toHaveLength(0);
  });

  it('Android back (cancel → close) while loading does the same', () => {
    const p = homePage();
    const xhr = { status: 200, abort: () => {} };
    getInto(p, p.fab, xhr);
    const cancel = p.doc.dispatch('cancel', { target: p.dlg });
    expect(cancel.defaultPrevented).toBe(false);
    p.dlg.close();
    answer(p, p.fab, xhr, form(p).form);
    expect(p.dlg.open).toBe(false);
  });

  it('offline: nothing opens, the toast says so', () => {
    const p = homePage();
    p.nav.onLine = false;
    expect(getInto(p, p.fab).defaultPrevented).toBe(true);
    expect(p.dlg.open).toBe(false);
    expect(p.doc.getElementById('toast')!.textContent).toContain("couldn't be opened");
  });

  it('a link inside an open sheet keeps what is shown until the answer comes', () => {
    const p = homePage();
    const f = form(p);
    p.body.replaceChildren(f.form);
    p.dlg.showModal();
    getInto(p, f.close, {});
    expect(p.body.querySelector('form')).toBe(f.form);
    expect(p.body.querySelector('.sheet-loading')).toBeNull();
  });

  it('saves (POST) never show the placeholder', () => {
    const p = homePage();
    p.doc.dispatch('htmx:beforeRequest', { detail: { elt: p.fab, target: p.body, requestConfig: { verb: 'post' }, xhr: {} } });
    expect(p.dlg.open).toBe(false);
  });

  it('"a save that swaps nothing" still closes and stays closed', () => {
    const p = homePage();
    const xhr = { status: 200, getResponseHeader: (h: string) => (h === 'HX-Reswap' ? 'none' : null) };
    getInto(p, p.row, xhr);
    p.doc.dispatch('htmx:afterSwap', { detail: { target: p.body, xhr } });
    p.doc.dispatch('htmx:afterRequest', { detail: { elt: p.row, xhr, requestConfig: { verb: 'get' } } });
    expect(p.dlg.open).toBe(false);
  });
});

describe('a save over Home (Home\'s view and the toast in one answer)', () => {
  function openedFromRow(): Page & Parts {
    const p = homePage();
    const xhr = { status: 200 };
    getInto(p, p.row, xhr);
    answer(p, p.row, xhr, form(p).form);
    return p;
  }

  it('closes the sheet and doesn\'t open it again; focus goes back to the same row in the new view', () => {
    const p = openedFromRow();
    p.doc.dispatch('closeSheet', {}); // HX-Trigger, before the swap
    expect(p.dlg.open).toBe(false);
    // htmx swaps #home-view (outerHTML): the old row is gone
    const newRow = el(p.doc, 'a', { class: 'hrow', 'hx-get': '/savings/debts/5?from=home', 'hx-target': '#sheet-body' });
    const newView = el(p.doc, 'div', { id: 'home-view' }, newRow);
    p.view.remove();
    p.main.append(newView);
    p.doc.activeElement = p.doc.body;
    p.doc.dispatch('htmx:afterSwap', { detail: { target: newView, xhr: { status: 200, getResponseHeader: () => null } } });
    p.doc.dispatch('htmx:afterSettle', {});
    p.runTimers(100);
    expect(p.dlg.open).toBe(false);
    expect(p.doc.activeElement).toBe(newRow);
  });

  it('an Undo in the toast gets focus first (after a delete)', () => {
    const p = openedFromRow();
    p.doc.dispatch('closeSheet', {});
    const undo = el(p.doc, 'button', { class: 'toast-btn' });
    p.doc.getElementById('toast')!.append(el(p.doc, 'div', { class: 'toast-msg' }, undo));
    p.doc.activeElement = p.doc.body;
    p.doc.dispatch('htmx:afterSettle', {});
    expect(p.doc.activeElement).toBe(undo);
  });
});

describe('the chart after Home\'s view is swapped in', () => {
  const days = JSON.stringify([
    { t: 'Tue, Dec 1', i: '$0.00', o: '$5.00', s: 'so far', bl: '', bs: '', bc: '', bt: '', x: 10, yi: 1, yo: 2, yp: null, f: false },
    { t: 'Wed, Dec 2', i: '$9.00', o: '$7.00', s: 'so far', bl: '', bs: '', bc: '', bt: '', x: 20, yi: 1, yo: 2, yp: null, f: false },
  ]);
  const chart = (doc: FakeDocument): { pace: FakeEl; plot: FakeEl; svg: FakeEl; ro: FakeEl } => {
    const svg = el(doc, 'svg', { class: 'pace-svg' }, el(doc, 'g', { class: 'pace-cross is-off', 'data-cross': '' }, el(doc, 'line')));
    const plot = el(doc, 'div', { 'data-pace': 'this', 'data-days': days, 'data-known': '1', 'data-n': '2', 'data-slot': '10', 'data-pad': '0', 'data-w': '340' }, svg);
    const ro = el(doc, 'p', { 'data-ro': 'o' });
    const pace = el(doc, 'section', { class: 'pace' }, ro, plot);
    return { pace, plot, svg, ro };
  };

  it('still reads days with the arrow keys and doesn\'t draw itself in again', () => {
    let first: ReturnType<typeof chart> | undefined;
    const p = loadPage((doc) => {
      first = chart(doc);
      doc.body.append(el(doc, 'div', { id: 'home-view' }, first.pace));
    });
    // (the first load may animate; a fake matchMedia isn't there, so check only the swap)
    const view = p.doc.getElementById('home-view')!;
    const fresh = chart(p.doc);
    view.replaceChildren(fresh.pace);
    Object.assign(fresh.plot, { isConnected: true }); // (the fake DOM has no isConnected)
    p.doc.dispatch('htmx:afterSwap', { detail: { target: view, xhr: { status: 200 } } });
    p.doc.dispatch('htmx:afterSettle', {});
    expect(fresh.svg.classList.contains('is-anim')).toBe(false);
    p.doc.dispatch('keydown', { target: fresh.plot, key: 'ArrowRight' } as never);
    expect(fresh.ro.textContent).toBe('$7.00');
    expect(first!.ro.textContent).toBe(''); // the old chart is gone and untouched
  });
});
