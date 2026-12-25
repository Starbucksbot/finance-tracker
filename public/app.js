// All page behaviour lives here: the CSP forbids inline scripts and handlers.

(() => {
  'use strict';

  const sheet = () => document.getElementById('sheet');
  const lib = globalThis.moneyLib;

  // Something was typed or picked in the open sheet since it opened (asked before it's thrown away).
  let sheetDirty = false;
  // Forms on the page itself with something typed that isn't saved yet (the page is never
  // reloaded under the person). A form leaves the set once it's saved, or once it's gone.
  const dirtyForms = new Set();
  const pageDirty = () => {
    for (const f of dirtyForms) {
      if (!document.documentElement.contains(f)) dirtyForms.delete(f); // swapped out
    }
    return dirtyForms.size > 0;
  };

  function openSheet() {
    const dlg = sheet();
    if (dlg && !dlg.open) dlg.showModal();
  }

  /** Close the sheet; with typed changes, only after asking (unless `force`: it was saved). */
  function closeSheet(force) {
    const dlg = sheet();
    if (!dlg || !dlg.open) return;
    if (!force && sheetDirty && !window.confirm('Discard what you typed?')) return;
    sheetDirty = false;
    dlg.close();
  }

  document.addEventListener('input', markDirty);
  document.addEventListener('change', markDirty);
  function markDirty(e) {
    const el = e.target;
    const form = el instanceof Element ? el.closest('form') : null;
    if (!e.isTrusted || !form || form.method === 'get') return; // filters and search lose nothing
    if (sheet()?.contains(el)) sheetDirty = true;
    else if (!el.closest('[role="search"], .export-form')) dirtyForms.add(form);
  }

  // Closed any other way (Escape, Android back): ask first too. `cancel` doesn't bubble.
  document.addEventListener('cancel', (e) => {
    if (e.target !== sheet() || !sheetDirty) return;
    if (window.confirm('Discard what you typed?')) sheetDirty = false;
    else e.preventDefault();
  }, true);
  document.addEventListener('close', (e) => {
    if (e.target !== sheet()) return;
    sheetDirty = false;
    // Closed while its content was still on its way (Back, the close button): drop the answer.
    if (loading && !loading.closed) {
      loading.closed = true;
      loading.xhr?.abort?.();
    }
  }, true);

  // A tap closes the sheet only when it both starts and ends on the dimmed backdrop: the sheet's
  // own padding (and a drag that starts inside it) has the <dialog> as its target too.
  let downOnBackdrop = false;
  document.addEventListener('pointerdown', (e) => {
    const dlg = sheet();
    downOnBackdrop = Boolean(dlg?.open) && e.target === dlg && lib.outside(dlg.getBoundingClientRect(), e.clientX, e.clientY);
  });

  // Show/hide password.
  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const toggle = target.closest('[data-toggle-password]');
    if (toggle) {
      const input = document.getElementById(toggle.getAttribute('data-toggle-password'));
      if (input instanceof HTMLInputElement) {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        toggle.setAttribute('aria-pressed', String(show));
        toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      }
      return;
    }

    // Close buttons inside the sheet, and taps on the dimmed backdrop.
    const dlg = sheet();
    if (target.closest('[data-close-sheet]') && dlg?.open) {
      e.preventDefault();
      closeSheet();
    } else if (target === dlg) {
      const onBackdrop = downOnBackdrop && lib.outside(dlg.getBoundingClientRect(), e.clientX, e.clientY);
      downOnBackdrop = false;
      if (onBackdrop) closeSheet();
    }
  });

  // htmx put new content in the sheet → show it (and focus the amount after "add another").
  // A fresh sheet starts clean; one that comes back with messages keeps what was typed.
  document.addEventListener('htmx:afterSwap', (e) => {
    if (e.detail?.target?.id !== 'sheet-body') return;
    // A save that answers "swap nothing" (HX-Reswap: none, e.g. a card paid from Home) closes
    // the sheet through its HX-Trigger, which runs first: don't open it again here.
    if (e.detail.xhr?.getResponseHeader?.('HX-Reswap') === 'none') return;
    // The sheet already shows its "Loading…" placeholder: that counts as a fresh sheet.
    const fresh = Boolean(loading) && loading.xhr === e.detail.xhr;
    if (fresh) loading = null;
    const wasOpen = sheet()?.open && !fresh;
    if (!wasOpen || (e.detail.xhr?.status || 200) < 400) sheetDirty = false; // "Save & add another"
    openSheet();
    // showModal() focuses a fresh sheet itself; the placeholder's close button is gone now.
    if (fresh) (e.detail.target.querySelector('[autofocus]') || e.detail.target.querySelector('[data-close-sheet]'))?.focus();
    else if (wasOpen) e.detail.target.querySelector('[autofocus]')?.focus();
  });

  // ---- the sheet opens on the tap ----

  // A tap on Add or a row fetches the sheet's content (a GET into #sheet-body). The sheet opens
  // at once with a placeholder (the trigger's data-sheet-title, else "Loading…") that the answer
  // replaces. If no answer is swapped in (offline, an error, "swap nothing") it closes again;
  // if the person closes it first, the answer is dropped. Nothing can be typed in it.
  let loading = null; // { xhr, closed }
  let opener = null; // hx-get of what opened the sheet, to put focus back on after Home is swapped
  const intoSheet = (d) => {
    const t = d?.target ?? d?.requestConfig?.target;
    return t instanceof Element && t.id === 'sheet-body' && !changes(d?.requestConfig?.verb);
  };
  function showLoading(d) {
    const dlg = sheet();
    const body = document.getElementById('sheet-body');
    if (!dlg || !body || dlg.open) return;
    const from = d.elt instanceof Element ? d.elt : null;
    const title = from?.closest('[data-sheet-title]')?.getAttribute('data-sheet-title') || '';
    const box = document.createElement('div');
    box.className = 'sheet-loading';
    box.setAttribute('aria-busy', 'true');
    const head = document.createElement('div');
    head.className = 'sheet-head';
    const h = document.createElement('h2');
    h.textContent = title || 'Loading…';
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'icon-btn sheet-x';
    x.setAttribute('data-close-sheet', '');
    x.setAttribute('aria-label', 'Close');
    head.append(h, x);
    box.append(head);
    if (title) {
      const p = document.createElement('p');
      p.className = 'sr-only';
      p.textContent = 'Loading…';
      box.append(p);
    }
    for (const w of ['skel-a', 'skel-b', 'skel-c']) {
      const bar = document.createElement('span');
      bar.className = `skel ${w}`;
      bar.setAttribute('aria-hidden', 'true');
      box.append(bar);
    }
    body.replaceChildren(box);
    sheetDirty = false;
    loading = { xhr: d.xhr, closed: false };
    opener = from?.getAttribute('hx-get') || null;
    openSheet();
  }
  /** No answer was swapped in for the placeholder: close the sheet and empty it. */
  function endLoading(xhr) {
    if (!loading || loading.xhr !== xhr) return;
    loading = null;
    closeSheet(true);
    const body = document.getElementById('sheet-body');
    if (body && !sheet()?.open) body.innerHTML = '';
  }
  // Opened from Home and saved, Home's view is swapped and the row that opened the sheet with
  // it: put focus on the same row in the new view instead of leaving it on <body>.
  function refocusOpener() {
    const lost = !document.activeElement || document.activeElement === document.body;
    if (!opener || !lost || sheet()?.open) return;
    const again = document.querySelector(`[hx-get="${CSS.escape(opener)}"]`);
    if (again instanceof HTMLElement) again.focus();
  }

  // Server says the save worked (HX-Trigger: closeSheet). The sheet's content is cleared a
  // moment later: other events from the same response still bubble up from the form in it.
  document.addEventListener('closeSheet', () => {
    closeSheet(true);
    setTimeout(() => {
      const body = document.getElementById('sheet-body');
      if (body && !sheet()?.open) body.innerHTML = '';
      focusUndo();
    }, 100);
  });

  // After a delete the row that opened the sheet is gone, so focus would fall to <body>: put it
  // on the toast's Undo instead (keyboard and TalkBack users can reach it before it fades).
  function focusUndo() {
    const undo = document.querySelector('#toast .toast-btn');
    const lost = !document.activeElement || document.activeElement === document.body;
    if (undo instanceof HTMLElement && lost) undo.focus();
  }
  document.addEventListener('htmx:afterSettle', () => {
    if (sheet()?.open) return;
    focusUndo();
    refocusOpener();
  });

  // The toast (Undo) waits while a finger is on it; :focus-within covers keyboards and TalkBack.
  document.addEventListener('pointerdown', (e) => {
    const msg = e.target instanceof Element ? e.target.closest('.toast-msg') : null;
    if (msg) msg.classList.add('held');
  });
  for (const type of ['pointerup', 'pointercancel']) {
    document.addEventListener(type, () => {
      for (const m of document.querySelectorAll('.toast-msg.held')) m.classList.remove('held');
    });
  }
  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('[data-reload]')) {
      e.preventDefault();
      window.location.reload();
    } else if (target?.closest('[data-toast-dismiss]')) {
      e.preventDefault();
      target.closest('.toast-msg')?.remove();
    }
  });

  // ---- one save per tap ----

  // While a change is on its way, another tap on the same form (or a link in it) is dropped and
  // its buttons are off, so a slow connection never saves an entry twice. GETs aren't held.
  const busyForms = new WeakSet();
  const busyByXhr = new WeakMap();
  const ownerOf = (elt) => (elt instanceof Element ? elt.closest('form') || elt : null);
  const changes = (verb) => String(verb || '').toLowerCase() !== 'get';

  document.addEventListener('htmx:confirm', (e) => {
    const owner = ownerOf(e.detail?.elt);
    if (owner && changes(e.detail.verb) && busyForms.has(owner)) e.preventDefault();
  });

  function setBusy(owner, on) {
    if (on) busyForms.add(owner);
    else busyForms.delete(owner);
    owner.toggleAttribute('aria-busy', on);
    const controls = owner.matches('form') ? owner.querySelectorAll('button[type="submit"], button:not([type]), a[hx-post]') : [owner];
    for (const c of controls) {
      if (on && !c.hasAttribute('disabled') && !c.hasAttribute('aria-disabled')) {
        c.setAttribute(c.matches('button') ? 'disabled' : 'aria-disabled', 'true');
        c.setAttribute('data-busy-off', '');
      } else if (!on && c.hasAttribute('data-busy-off')) {
        c.removeAttribute('disabled');
        c.removeAttribute('aria-disabled');
        c.removeAttribute('data-busy-off');
      }
    }
  }

  // A plain form (no htmx) posts once; the buttons go off just after the submit, so the one that
  // was tapped still sends its name. Coming back to the page (Back) makes them usable again.
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (e.defaultPrevented || !(form instanceof HTMLFormElement) || form.method !== 'post') return;
    if (form.hasAttribute('data-sent')) {
      e.preventDefault();
      return;
    }
    form.setAttribute('data-sent', '');
    setTimeout(() => setBusy(form, true), 0);
    setTimeout(() => {
      form.removeAttribute('data-sent');
      setBusy(form, false);
    }, 15000);
  });
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    for (const form of document.querySelectorAll('form[data-sent]')) {
      form.removeAttribute('data-sent');
      setBusy(form, false);
    }
  });

  // ---- when a request fails: say so, and keep what was typed ----

  const PROBLEMS = {
    offline: "You're offline, so this wasn't saved. What you typed is still here: try again when you have signal.",
    send: "Couldn't reach the app, so this wasn't saved. What you typed is still here: check your connection and try again.",
    // opening a sheet, searching, "Show more": nothing was being saved
    offlineOpen: "You're offline, so this couldn't be opened. Try again when you have signal.",
    sendOpen: "Couldn't reach the app, so this couldn't be opened. Check your connection and try again.",
    timeout: 'The app took too long to answer. Check whether it was saved before trying again.',
    expired: 'This page expired or you were signed out. Reload it (you may need to sign in again), then try once more.',
  };
  // The hidden "refresh the numbers" loader stays quiet: nothing the person did failed.
  const quiet = (elt) => elt instanceof Element && elt.hasAttribute('data-refresh');

  /** Offline / couldn't reach the app: worded by whether the request would have saved anything. */
  const unreachable = (detail, offline) => {
    const saving = changes(detail?.requestConfig?.verb ?? detail?.verb ?? 'post');
    if (offline) return saving ? PROBLEMS.offline : PROBLEMS.offlineOpen;
    return saving ? PROBLEMS.send : PROBLEMS.sendOpen;
  };

  /** A message the person can't miss: inside the open sheet next to the form, else as a toast. */
  function showProblem(elt, text, reload) {
    const dlg = sheet();
    const inSheet = Boolean(dlg?.open) && elt instanceof Element && dlg.contains(elt);
    const action = document.createElement('button');
    action.type = 'button';
    action.className = inSheet ? 'btn btn-secondary' : 'toast-btn';
    action.textContent = reload ? 'Reload' : 'OK';
    action.setAttribute(reload ? 'data-reload' : 'data-toast-dismiss', '');
    if (inSheet) {
      for (const old of dlg.querySelectorAll('.req-error')) old.remove();
      const box = document.createElement('div');
      box.className = 'req-error';
      box.setAttribute('role', 'alert');
      const p = document.createElement('p');
      p.className = 'msg msg-error';
      p.textContent = text;
      box.append(p);
      if (reload) box.append(action);
      const form = elt.closest('form');
      // right above the first button that can be seen (the split's "Add a part" may be hidden)
      const before = [...(form?.querySelectorAll('button[type="submit"], button:not([type])') || [])]
        .find((b) => !b.closest('[hidden]'));
      if (before) before.before(box);
      else (form || document.getElementById('sheet-body') || dlg).prepend(box);
      box.scrollIntoView({ block: 'nearest' });
      return;
    }
    const toast = document.getElementById('toast');
    if (!toast) return;
    // the same message again (search as you type, offline): leave it, don't alert again
    const shown = toast.querySelector('.toast-msg.toast-stay[role="alert"] span');
    if (shown && shown.textContent === text) return;
    const msg = document.createElement('div');
    msg.className = 'toast-msg toast-stay';
    msg.setAttribute('role', 'alert');
    const span = document.createElement('span');
    span.textContent = text;
    msg.append(span, action);
    toast.replaceChildren(msg);
  }

  document.addEventListener('htmx:beforeRequest', (e) => {
    const elt = e.detail?.elt;
    if (navigator.onLine === false) {
      e.preventDefault();
      if (!quiet(elt)) showProblem(elt, unreachable(e.detail, true));
      return;
    }
    for (const old of sheet()?.querySelectorAll('.req-error') || []) old.remove();
    if (intoSheet(e.detail)) showLoading(e.detail);
    const owner = ownerOf(elt);
    const verb = e.detail?.requestConfig?.verb;
    if (owner && changes(verb)) {
      setBusy(owner, true);
      if (e.detail.xhr) busyByXhr.set(e.detail.xhr, owner);
    }
  });

  document.addEventListener('htmx:afterRequest', (e) => {
    // htmx swaps before this event: a placeholder still waiting got no content (error, offline, 204)
    if (loading && loading.xhr === e.detail?.xhr) endLoading(e.detail.xhr);
    const owner = e.detail?.xhr ? busyByXhr.get(e.detail.xhr) : null;
    if (owner) setBusy(owner, false);
    // a page form that saved: what was typed in it is saved, so resume may refresh again
    const elt = e.detail?.elt;
    const status = e.detail?.xhr?.status || 0;
    if (elt instanceof Element && status > 0 && status < 400 && changes(e.detail?.requestConfig?.verb)) {
      const form = elt.closest('form');
      if (form) dirtyForms.delete(form);
    }
  });

  document.addEventListener('htmx:sendError', (e) => {
    if (!quiet(e.detail?.elt)) showProblem(e.detail?.elt, unreachable(e.detail, navigator.onLine === false));
  });
  document.addEventListener('htmx:timeout', (e) => {
    if (!quiet(e.detail?.elt)) showProblem(e.detail?.elt, PROBLEMS.timeout);
  });

  // A failed request: a sheet that comes back with its messages (400) is shown as usual; the
  // error page (page expired, not found, server error) is never swapped in: its words are shown.
  document.addEventListener('htmx:beforeSwap', (e) => {
    const d = e.detail;
    if (loading?.closed && loading.xhr === d?.xhr) {
      d.shouldSwap = false; // the sheet was closed before it came: don't open it again
      return;
    }
    const status = d?.xhr?.status || 0;
    if (status < 400) return;
    const text = typeof d.serverResponse === 'string' ? d.serverResponse : '';
    const page = text.includes('data-error-page')
      ? new DOMParser().parseFromString(text, 'text/html').querySelector('[data-error-page]')
      : null;
    if (d.shouldSwap && !page) return; // a form with its validation messages
    d.shouldSwap = false;
    const from = d.requestConfig?.elt || d.elt; // detail.elt is the swap target here
    if (quiet(from)) return;
    if (page?.hasAttribute('data-reload')) return showProblem(from, PROBLEMS.expired, true);
    const said = page?.querySelector('p')?.textContent?.trim();
    showProblem(from, said || `That didn't work (error ${status}). Nothing was changed. Try again in a moment.`, status === 403 && !page);
  });

  // ---- coming back to the app ----

  // A phone keeps the app open in the background for days: when it comes back, the numbers
  // (left today, streak, "Nothing spent today") are refreshed, and the whole page is reloaded
  // once the day has changed. Never while a sheet is open or something was typed on the page.
  const shownDay = document.body?.getAttribute('data-today') || null;
  const zone = document.body?.getAttribute('data-tz') || null;
  let hiddenAt = null;
  function resume() {
    const action = lib.onResume({ hiddenAt, now: Date.now(), shownDay, today: zone ? lib.dayIn(zone, new Date()) : null });
    hiddenAt = null;
    if (!action || sheet()?.open || pageDirty() || navigator.onLine === false) return;
    if (action === 'reload') window.location.reload();
    else if (document.querySelector('[data-refresh]') && window.htmx) window.htmx.trigger(document.body, 'entriesChanged');
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') hiddenAt = Date.now();
    else resume();
  });
  window.addEventListener('pagehide', () => {
    hiddenAt = Date.now();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) resume();
  });

  // ---- entry form: favorites and category memory ----

  /** Tick a category chip (and show it). */
  function pickCategory(form, id) {
    const radio = form.querySelector(`input[name="categoryId"][value="${CSS.escape(String(id))}"]`);
    if (!(radio instanceof HTMLInputElement)) return false;
    radio.checked = true;
    return true;
  }

  function setType(form, type) {
    const radio = form.querySelector(`input[name="type"][value="${CSS.escape(type)}"]`);
    if (radio instanceof HTMLInputElement && !radio.checked) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  // A favorite fills the whole form; the person still taps Save.
  document.addEventListener('click', (e) => {
    const fav = e.target instanceof Element ? e.target.closest('[data-fav-cat]') : null;
    const form = fav?.closest('form');
    if (!fav || !form) return;
    setType(form, fav.getAttribute('data-fav-type') || 'expense');
    if (pickCategory(form, fav.getAttribute('data-fav-cat'))) form.dataset.catPicked = '1';
    form.elements.amount.value = fav.getAttribute('data-fav-amount') || '';
    form.elements.note.value = fav.getAttribute('data-fav-note') || '';
    // The card it's usually paid with, or Cash or debit ('' — also when that card isn't offered).
    const card = form.querySelector('select[name="accountId"]');
    if (card) {
      const want = fav.getAttribute('data-fav-account') || '';
      card.value = [...card.querySelectorAll('option')].some((o) => o.value === want) ? want : '';
    }
    if (sheet()?.contains(form)) sheetDirty = true;
    for (const f of form.querySelectorAll('[data-fav-cat]')) f.classList.toggle('on', f === fav);
  });

  // A category the person tapped themselves is never overwritten by category memory.
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (input instanceof HTMLInputElement && input.name === 'categoryId' && e.isTrusted && input.form) {
      input.form.dataset.catPicked = '1';
    }
  });

  // Category memory: a note used before fills its last category for the current type.
  document.addEventListener('input', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.name !== 'note' || !input.list) return;
    const form = input.form;
    if (!form || form.dataset.catPicked === '1') return;
    const typed = input.value.trim().toLowerCase();
    if (!typed) return;
    const type = form.querySelector('input[name="type"]:checked')?.value === 'income' ? 'income' : 'expense';
    for (const opt of input.list.options) {
      if (opt.value.trim().toLowerCase() !== typed) continue;
      const id = opt.getAttribute(`data-${type}`);
      if (id) pickCategory(form, id);
      return;
    }
  });

  // Expense/Refund/Income toggle shows only the matching category chips (spending ones for a refund).
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.name !== 'type') return;
    const form = input.form;
    if (!form) return;
    // a refund goes back to a spending category
    const want = input.value === 'income' ? 'income' : 'expense';
    for (const chip of form.querySelectorAll('.chip[data-kind]')) {
      const match = chip.getAttribute('data-kind') === want;
      chip.hidden = !match;
      const radio = chip.querySelector('input');
      if (!match && radio?.checked) {
        radio.checked = false;
        delete form.dataset.catPicked;
      }
    }
  });

  // ---- entry form: Today / Yesterday ----

  // Two buttons beside the date set it to the person's today (body's data-today, in their own
  // zone) or the day before. The one matching the date shows as picked, also after the date is
  // picked by hand (a class, not aria-pressed: they set
  // the date, they don't toggle; the date field says which day it is). They need this script, so they start hidden.
  const dayShift = (btn) => {
    const today = document.body?.getAttribute('data-today') || '';
    return lib.shiftDay(today, Number(btn.getAttribute('data-date-shift')) || 0);
  };
  const dateOf = (form) => form?.querySelector('input[name="date"]') || null;
  function syncDayChips(form) {
    const date = dateOf(form);
    if (!date) return;
    for (const btn of form.querySelectorAll('[data-date-shift]')) {
      const day = dayShift(btn);
      btn.classList.toggle('on', day !== null && day === date.value);
    }
  }
  function revealDayChips(root) {
    if (!lib.shiftDay(document.body?.getAttribute('data-today') || '', 0)) return; // no day known
    for (const box of root.querySelectorAll('[data-date-quick][hidden]')) {
      box.hidden = false;
      syncDayChips(box.closest('form'));
    }
  }
  revealDayChips(document);
  document.addEventListener('htmx:afterSwap', (e) => {
    if (e.detail?.target?.querySelectorAll) revealDayChips(e.detail.target);
  });
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-date-shift]') : null;
    const form = btn?.closest('form');
    const date = dateOf(form);
    const day = btn ? dayShift(btn) : null;
    if (!form || !date || !day) return;
    if (date.value !== day) {
      date.value = day;
      if (sheet()?.contains(form)) sheetDirty = true; // closing asks first, as after typing
      else dirtyForms.add(form);
    }
    syncDayChips(form);
  });
  for (const type of ['input', 'change']) {
    document.addEventListener(type, (e) => {
      const input = e.target;
      const form = input instanceof HTMLInputElement && input.name === 'date' ? input.closest('form') : null;
      if (form?.querySelector('[data-date-shift]')) syncDayChips(form);
    });
  }

  // ---- card / loan payment: Minimum / Planned / Full ----

  // Buttons above the amount fill it with that amount (data-pay-fill); the one matching what's in
  // the field shows as picked (class 'on'), also after typing. They need this script, so they start hidden.
  const payAmountOf = (form) => form?.querySelector('input[name="amount"]') || null;
  function syncPayChips(form) {
    const amount = payAmountOf(form);
    if (!amount) return;
    const typed = lib.amountCents(amount.value, undefined, undefined, document.body?.dataset?.currency);
    for (const btn of form.querySelectorAll('[data-pay-fill]')) {
      btn.classList.toggle('on', typed !== null && typed === Number(btn.getAttribute('data-pay-cents')));
    }
  }
  function revealPayChips(root) {
    for (const box of root.querySelectorAll('[data-pay-quick][hidden]')) {
      box.hidden = false;
      syncPayChips(box.closest('form'));
    }
  }
  revealPayChips(document);
  document.addEventListener('htmx:afterSwap', (e) => {
    if (e.detail?.target?.querySelectorAll) revealPayChips(e.detail.target);
  });
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-pay-fill]') : null;
    const form = btn?.closest('form');
    const amount = payAmountOf(form);
    if (!form || !amount) return;
    const fill = btn.getAttribute('data-pay-fill') || '';
    if (amount.value !== fill) {
      amount.value = fill;
      if (sheet()?.contains(form)) sheetDirty = true; // closing asks first, as after typing
      else dirtyForms.add(form);
    }
    syncPayChips(form);
  });
  document.addEventListener('input', (e) => {
    const input = e.target;
    const form = input instanceof HTMLInputElement && input.name === 'amount' ? input.closest('form') : null;
    if (form?.querySelector('[data-pay-fill]')) syncPayChips(form);
  });

  // ---- entry form: split across categories ----

  /** What was typed → cents, by the server's own rule (lib.js), or null. */
  const cents = (text) => lib.amountCents(text, undefined, undefined, document.body?.dataset?.currency);

  function splitOn(form, on) {
    const box = form.querySelector('[data-split]');
    const flag = form.querySelector('[data-split-flag]');
    if (!box || !flag) return;
    box.hidden = !on;
    flag.value = on ? '1' : '';
    for (const el of form.querySelectorAll('[data-split-single]')) el.hidden = on;
    if (on && form.elements.repeat) form.elements.repeat.value = 'never'; // a split can't repeat
    syncSplitKind(form);
    updateSplit(form);
    if (on) box.querySelector('select')?.focus();
  }

  /** Only the categories of the chosen type can be picked for a part. */
  function syncSplitKind(form) {
    const type = form.querySelector('input[name="type"]:checked')?.value === 'income' ? 'income' : 'expense';
    for (const group of form.querySelectorAll('[data-split] optgroup[data-kind]')) {
      group.disabled = group.getAttribute('data-kind') !== type;
    }
    for (const sel of form.querySelectorAll('[data-split] select')) {
      const opt = sel.selectedOptions[0];
      if (opt && opt.parentElement instanceof HTMLOptGroupElement && opt.parentElement.disabled) sel.value = '';
    }
  }

  /** The line under the parts: what's left to split (the last part's placeholder shows it too). */
  function updateSplit(form) {
    const box = form.querySelector('[data-split]');
    const out = box?.querySelector('[data-split-left]');
    if (!box || !out || box.hidden) return;
    const symbol = box.getAttribute('data-symbol') || '';
    const show = (c) => `${symbol}${(c / 100).toFixed(2)}`;
    const rows = [...box.querySelectorAll('[data-split-row]')].filter((r) => !r.hidden);
    const total = cents(form.elements.amount.value);
    let sum = 0;
    for (const r of rows) sum += cents(r.querySelector('input')?.value) || 0;
    for (const r of rows) r.querySelector('input').placeholder = '0.00';
    if (total === null) {
      out.textContent = 'Enter the total above first.';
      out.className = 'split-left';
      return;
    }
    const left = total - sum;
    const last = rows[rows.length - 1]?.querySelector('input');
    if (last && !last.value && left > 0) last.placeholder = (left / 100).toFixed(2);
    out.textContent = left > 0 ? `Remaining: ${show(left)}` : left < 0 ? `Over by ${show(-left)}` : 'Adds up to the total.';
    out.className = `split-left${left < 0 ? ' over' : left === 0 ? ' done' : ''}`;
  }

  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const form = target?.closest('form');
    if (!target || !form) return;
    if (target.closest('[data-split-open]')) {
      e.preventDefault();
      splitOn(form, true);
    } else if (target.closest('[data-split-close]')) {
      e.preventDefault();
      splitOn(form, false);
    } else if (target.closest('[data-split-add]')) {
      e.preventDefault();
      const next = form.querySelector('[data-split-row][hidden]');
      if (next) {
        next.hidden = false;
        next.querySelector('select')?.focus();
      }
      if (!form.querySelector('[data-split-row][hidden]')) target.closest('[data-split-add]').hidden = true;
      updateSplit(form);
    }
  });

  document.addEventListener('input', (e) => {
    const form = e.target instanceof Element ? e.target.closest('form') : null;
    if (form?.querySelector('[data-split]')) updateSplit(form);
  });

  document.addEventListener('change', (e) => {
    const input = e.target;
    if (input instanceof HTMLInputElement && input.name === 'type' && input.form?.querySelector('[data-split]')) {
      syncSplitKind(input.form);
    }
  });

  // A form that comes back with the split open (a failed save) shows what's left right away.
  document.addEventListener('htmx:afterSwap', (e) => {
    for (const form of e.detail?.target?.querySelectorAll?.('form') || []) {
      if (form.querySelector('[data-split]:not([hidden])')) updateSplit(form);
    }
  });
  for (const form of document.querySelectorAll('form')) {
    if (form.querySelector('[data-split]:not([hidden])')) updateSplit(form);
  }

  // ---- Home: the month's chart ----

  // The chart is drawn on the server. This reads any day of it (tap or drag along it, hover with
  // a mouse, arrow keys) and switches between the two months. Each day's numbers, already
  // formatted, come from the plot's data-days. Listeners sit on the document, so they keep
  // working after Home's view is swapped in again.
  const pace = { plot: null, days: [], pinned: null, hover: null, drag: null };
  const paceDays = (plot) => {
    try { return JSON.parse(plot.getAttribute('data-days') || '[]'); } catch { return []; }
  };
  const paceUse = (plot) => {
    if (pace.plot === plot) return;
    pace.plot = plot;
    pace.days = paceDays(plot);
    pace.pinned = null;
    pace.hover = null;
    pace.drag = null;
  };
  function paceShow(announce) {
    const plot = pace.plot;
    if (!plot || !plot.isConnected) return;
    const root = plot.closest('.pace');
    const known = Number(plot.getAttribute('data-known')) || 1;
    const v = pace.days[(pace.hover ?? pace.pinned ?? known) - 1];
    if (!root || !v) return;
    const set = (k, text) => {
      const el = root.querySelector(`[data-ro="${k}"]`);
      if (el) el.textContent = text;
    };
    set('t', v.t); set('s', v.s); set('s2', v.s); set('i', v.i); set('o', v.o); set('bl', v.bl); set('b', v.bs);
    const b = root.querySelector('[data-ro="b"]');
    if (b) b.className = v.bc;
    const budget = root.querySelector('[data-ro-budget]');
    if (budget instanceof HTMLElement) budget.hidden = plot.getAttribute('data-has-plan') !== '1';
    const cross = plot.querySelector('[data-cross]');
    if (cross) {
      cross.classList.toggle('is-off', pace.hover === null && pace.pinned === null);
      cross.classList.toggle('is-future', Boolean(v.f));
      const line = cross.querySelector('line');
      if (line) { line.setAttribute('x1', v.x); line.setAttribute('x2', v.x); }
      const put = (sel, y) => {
        const c = cross.querySelector(sel);
        if (c && y !== null) { c.setAttribute('cx', v.x); c.setAttribute('cy', y); }
      };
      put('.pace-cross-in', v.yi); put('.pace-cross-out', v.yo); put('.pace-cross-plan', v.yp);
    }
    const live = root.querySelector('[data-pace-live]');
    if (announce && live) live.textContent = `${v.t}. Money in ${v.s} ${v.i}. Money out ${v.s} ${v.o}.${v.bt ? ` ${v.bt}.` : ''}`;
  }
  const paceDayAt = (plot, clientX) => {
    const r = plot.getBoundingClientRect();
    const w = Number(plot.getAttribute('data-w')) || 340;
    const x = (clientX - r.left) * (w / (r.width || w));
    const n = Number(plot.getAttribute('data-n')) || pace.days.length || 1;
    const d = Math.floor((x - Number(plot.getAttribute('data-pad'))) / Number(plot.getAttribute('data-slot'))) + 1;
    return Math.min(n, Math.max(1, d || 1));
  };
  const pacePlotOf = (t) => (t instanceof Element ? t.closest('[data-pace]') : null);

  document.addEventListener('pointerdown', (e) => {
    const plot = pacePlotOf(e.target);
    if (!plot || (e.pointerType === 'mouse' && e.button !== 0)) return;
    paceUse(plot);
    pace.drag = e.pointerId;
    pace.pinned = paceDayAt(plot, e.clientX);
    pace.hover = null;
    paceShow(false);
  });
  document.addEventListener('pointermove', (e) => {
    if (pace.drag === e.pointerId && pace.plot) {
      const d = paceDayAt(pace.plot, e.clientX);
      if (d !== pace.pinned) { pace.pinned = d; paceShow(false); }
      return;
    }
    const plot = pacePlotOf(e.target);
    if (!plot || e.pointerType !== 'mouse') return;
    paceUse(plot);
    const d = paceDayAt(plot, e.clientX);
    if (d !== pace.hover) { pace.hover = d; paceShow(false); }
  });
  document.addEventListener('pointerup', (e) => {
    if (pace.drag !== e.pointerId) return;
    pace.drag = null;
    paceShow(true);
  });
  // A vertical swipe scrolled the page instead: keep the day picked so far.
  document.addEventListener('pointercancel', (e) => { if (pace.drag === e.pointerId) pace.drag = null; });
  document.addEventListener('pointerout', (e) => {
    const plot = pacePlotOf(e.target);
    if (!plot || e.pointerType !== 'mouse' || plot !== pace.plot || pace.hover === null) return;
    if (e.relatedTarget instanceof Node && plot.contains(e.relatedTarget)) return;
    pace.hover = null;
    paceShow(false);
  });
  document.addEventListener('keydown', (e) => {
    const plot = pacePlotOf(e.target);
    if (!plot || e.target !== plot) return;
    paceUse(plot);
    const n = Number(plot.getAttribute('data-n')) || pace.days.length;
    const cur = pace.pinned ?? (Number(plot.getAttribute('data-known')) || 1);
    let d = null;
    if (e.key === 'ArrowLeft') d = cur - 1;
    else if (e.key === 'ArrowRight') d = cur + 1;
    else if (e.key === 'Home') d = 1;
    else if (e.key === 'End') d = n;
    else if (e.key === 'Escape' && pace.pinned !== null) { pace.pinned = null; paceShow(true); return; }
    if (d === null) return;
    e.preventDefault();
    pace.pinned = Math.min(n, Math.max(1, d));
    pace.hover = null;
    paceShow(true);
  });
  // "This month" / "Last month"
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-pace-show]') : null;
    const root = btn?.closest('.pace');
    if (!btn || !root || btn.getAttribute('aria-pressed') === 'true') return;
    const key = btn.getAttribute('data-pace-show');
    for (const b of root.querySelectorAll('[data-pace-show]')) b.setAttribute('aria-pressed', String(b === btn));
    let shown = null;
    for (const p of root.querySelectorAll('[data-pace]')) {
      const on = p.getAttribute('data-pace') === key;
      if (p instanceof HTMLElement) p.hidden = !on;
      if (on) shown = p;
    }
    if (!shown) return;
    for (const [k, attr] of [['plan', 'data-has-plan'], ['pace', 'data-has-pace']]) {
      const li = root.querySelector(`[data-legend="${k}"]`);
      if (li instanceof HTMLElement) li.hidden = shown.getAttribute(attr) !== '1';
    }
    pace.plot = null;
    paceUse(shown);
    paceShow(true);
  });
  // The month switch needs this script, so it starts hidden. Lines draw in on the first load only.
  const paceReveal = () => {
    for (const seg of document.querySelectorAll('[data-pace-seg][hidden]')) seg.hidden = false;
  };
  paceReveal();
  document.addEventListener('htmx:afterSettle', paceReveal);
  if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    for (const svg of document.querySelectorAll('[data-pace]:not([hidden]) .pace-svg')) svg.classList.add('is-anim');
  }

  // ---- Search ----

  // Results swapped in as you type: say how many matched (the live region stays on the page).
  // "Show more" swaps itself out: put focus on the start of the new page instead of <body>.
  document.addEventListener('htmx:afterSwap', () => {
    const results = document.getElementById('search-results');
    const status = document.querySelector('[data-search-status]');
    const text = results?.getAttribute('data-status') || '';
    if (status && text && status.textContent !== text) status.textContent = text;
    for (const start of document.querySelectorAll('[data-more-start]:not([data-seen])')) {
      start.setAttribute('data-seen', '');
      if (start instanceof HTMLElement) start.focus();
    }
  });

  // ---- Import from bank ----

  // Upload: the file picker needs this script, so it starts hidden with the paste box open.
  for (const form of document.querySelectorAll('[data-import-form]')) {
    const picker = form.querySelector('[data-import-picker]');
    const paste = form.querySelector('[data-import-paste]');
    if (picker instanceof HTMLElement) picker.hidden = false;
    if (paste instanceof HTMLDetailsElement && !form.querySelector('[data-import-text]')?.value) paste.open = false;
  }

  // Upload: read the picked file here (FileReader), check it, put its text in the form and send it.
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || !input.matches('[data-import-file]')) return;
    const form = input.closest('[data-import-form]');
    const file = input.files?.[0];
    if (!form || !file) return;
    const errorEl = form.querySelector('[data-import-error]');
    const statusEl = form.querySelector('[data-import-status]');
    const maxBytes = Number(form.getAttribute('data-max-bytes')) || 2097152;
    const maxRows = Number(form.getAttribute('data-max-rows')) || 5000;
    const fail = (msg) => {
      if (errorEl) {
        errorEl.textContent = msg;
        errorEl.hidden = false;
      }
      if (statusEl) statusEl.textContent = '';
      input.value = '';
    };
    if (errorEl) errorEl.hidden = true;
    if (file.size === 0) return fail('That file is empty.');
    if (file.size > maxBytes) {
      return fail('That file is too big to import in one go (2 MB at most). Export a shorter date range and try again.');
    }
    if (/\.(xlsx?|pdf|ofx|qfx|qif)$/i.test(file.name)) {
      return fail('That isn’t a CSV file. In your bank’s download options pick CSV (sometimes “spreadsheet” or “Excel CSV”).');
    }
    if (statusEl) statusEl.textContent = 'Reading the file…';
    const read = (encoding) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file, encoding);
    });
    void (async () => {
      try {
        let text = await read('utf-8');
        // Not UTF-8 (older bank exports are Windows-1252): read it again that way.
        if (text.includes('\uFFFD')) text = await read('windows-1252');
        if (text.includes('\u0000')) return fail('That doesn’t look like a CSV file. Pick the CSV file your bank made.');
        const lines = text.split(/\r\n|\n|\r/).filter((l) => l.trim() !== '').length;
        if (lines > maxRows + 60) {
          return fail(`That file has about ${lines.toLocaleString('en-US')} lines; ${maxRows.toLocaleString('en-US')} at most. Export a shorter date range.`);
        }
        // Sent as a form field: it must fit the server's 3 MB once encoded.
        if (encodeURIComponent(text).length > 3000000) {
          return fail('That file is too big to import in one go. Export a shorter date range and try again.');
        }
        const box = form.querySelector('[data-import-text]');
        const name = form.querySelector('[data-import-name]');
        if (!(box instanceof HTMLTextAreaElement)) return;
        box.value = text;
        if (name instanceof HTMLInputElement) name.value = file.name.slice(0, 120);
        if (statusEl) statusEl.textContent = 'Checking the lines…';
        form.requestSubmit();
      } catch {
        fail('Couldn’t read that file. Try downloading it from your bank again.');
      }
    })();
  });

  // Preview: keep the counts and the button in step with the ticks and categories.
  function updateImportCounts(form) {
    let include = 0;
    let need = 0;
    for (const row of form.querySelectorAll('[data-imp-row]')) {
      const box = row.querySelector('input[type="checkbox"]');
      const sel = row.querySelector('select');
      const on = box instanceof HTMLInputElement && box.checked;
      if (on) include++;
      const missing = on && sel instanceof HTMLSelectElement && sel.value === '';
      if (missing) need++;
      sel?.classList.toggle('has-error', missing);
      row.classList.toggle('off', !on);
    }
    const count = document.querySelector('[data-imp-count]');
    const needEl = document.querySelector('[data-imp-need]');
    const btn = form.querySelector('[data-imp-submit]');
    if (count) count.textContent = String(include);
    if (needEl) {
      needEl.textContent = String(need);
      needEl.classList.toggle('warn', need > 0);
    }
    if (btn) btn.textContent = `Import ${include} ${include === 1 ? 'entry' : 'entries'}`;
  }
  document.addEventListener('change', (e) => {
    const form = e.target instanceof Element ? e.target.closest('[data-import-preview]') : null;
    if (form) updateImportCounts(form);
  });
  for (const form of document.querySelectorAll('[data-import-preview]')) updateImportCounts(form);

  // Export page: quick-pick chips fill both month fields, then tell htmx the form changed.
  document.addEventListener('click', (e) => {
    const chip = e.target instanceof Element ? e.target.closest('[data-range-from]') : null;
    if (!chip) return;
    const form = chip.closest('form');
    if (!form) return;
    form.elements.from.value = chip.getAttribute('data-range-from');
    form.elements.to.value = chip.getAttribute('data-range-to');
    for (const c of form.querySelectorAll('[data-range-from]')) c.classList.toggle('on', c === chip);
    form.elements.to.dispatchEvent(new Event('change', { bubbles: true }));
  });

  // Typing in the month fields clears the chip highlight.
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || (input.name !== 'from' && input.name !== 'to')) return;
    if (!input.closest('.export-form') || !e.isTrusted) return;
    for (const c of input.form.querySelectorAll('[data-range-from]')) c.classList.remove('on');
  });

  // ---- push notifications ----

  const pushSupported =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;

  async function postJson(url, csrf, body) {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(body || {}),
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return res.json();
  }

  // URL-safe base64 → bytes (applicationServerKey).
  function keyBytes(b64) {
    const s = b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /** The server's current VAPID public key. */
  async function serverKey() {
    const res = await fetch('/push/key', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { key } = await res.json();
    return keyBytes(key);
  }

  /** Was this subscription made with `key`? (A new or restored database has a new key pair.) */
  function madeWith(sub, key) {
    const k = sub.options && sub.options.applicationServerKey;
    if (!k) return false;
    const a = new Uint8Array(k);
    return a.length === key.length && a.every((b, i) => b === key[i]);
  }

  /**
   * This browser's subscription, made with the server's current key: an old one made with
   * another key is replaced (the push service would refuse every send to it). `create`: make
   * one when there's none. Then the server is told about it (it may have dropped it, or it may
   * belong to whoever was signed in before). Returns the subscription or null.
   */
  async function syncSubscription(reg, csrf, create) {
    let sub = await reg.pushManager.getSubscription();
    if (!sub && !create) return null;
    const key = await serverKey();
    if (sub && !madeWith(sub, key)) {
      try {
        await postJson('/push/unsubscribe', csrf, { endpoint: sub.endpoint });
      } catch {
        // the server drops it on its own once it keeps failing
      }
      await sub.unsubscribe();
      sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await postJson('/push/subscribe', csrf, sub.toJSON());
    return sub;
  }

  // Every signed-in page registers the service worker (same file and scope as push uses), so a
  // page that can't load shows the app's offline page instead of the browser's error. A newer
  // sw.js is picked up on its own: the browser re-checks it (served no-cache) on page loads.
  if (
    'serviceWorker' in navigator &&
    window.isSecureContext &&
    document.body &&
    document.body.hasAttribute('data-push-sync')
  ) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // no worker: the browser shows its own offline page
    });
  }

  // On any signed-in page: make sure the server has this phone's current subscription. Checked
  // locally each page (cheap); the server is only asked again when the session or the
  // subscription changed — e.g. the browser renewed it on its own (sw.js, pushsubscriptionchange).
  const syncToken = (() => {
    if (!document.body || !document.body.hasAttribute('data-push-sync')) return null;
    try {
      return JSON.parse(document.body.getAttribute('hx-headers') || '{}')['X-CSRF-Token'] || null;
    } catch {
      return null;
    }
  })();
  if (syncToken && pushSupported && Notification.permission === 'granted' && !document.querySelector('[data-push]')) {
    void (async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (!sub) return;
        const mark = `${syncToken} ${sub.endpoint}`;
        let seen = null;
        try {
          seen = sessionStorage.getItem('push-synced');
        } catch {
          // storage off: check every page
        }
        if (seen === mark) return;
        const now = await syncSubscription(reg, syncToken, false);
        if (now) sessionStorage.setItem('push-synced', `${syncToken} ${now.endpoint}`);
      } catch {
        // try again on the next page
      }
    })();
  }

  // Signing out turns notifications off on this phone (the server drops it too).
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || form.getAttribute('action') !== '/logout' || !pushSupported) return;
    e.preventDefault();
    const leave = () => form.submit(); // submit() fires no submit event
    const timeout = new Promise((resolve) => setTimeout(resolve, 1500));
    const off = (async () => {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (sub) await sub.unsubscribe();
    })().catch(() => {});
    try {
      sessionStorage.removeItem('push-synced');
    } catch {
      // nothing to clear
    }
    void Promise.race([off, timeout]).then(leave);
  });

  // ---- Settings → Notifications: turn push on/off for this phone ----

  const push = document.querySelector('[data-push]');
  if (push) setUpPush(push);

  function setUpPush(box) {
    const status = box.querySelector('[data-push-status]');
    const blocked = box.querySelector('[data-push-blocked]');
    const btnOn = box.querySelector('[data-push-on]');
    const btnOff = box.querySelector('[data-push-off]');
    const btnTest = box.querySelector('[data-push-test]');
    const csrf = box.getAttribute('data-csrf') || '';

    function show(state, text) {
      status.textContent = text;
      status.classList.toggle('on', state === 'on');
      status.classList.toggle('blocked', state === 'blocked');
      blocked.hidden = state !== 'blocked';
      btnOn.hidden = state !== 'off';
      btnOff.hidden = state !== 'on';
      btnTest.hidden = state !== 'on';
    }

    function busy(on) {
      for (const b of [btnOn, btnOff, btnTest]) b.disabled = on;
    }

    async function registration() {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      return navigator.serviceWorker.ready;
    }

    let refreshing = false;
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        if (!pushSupported) {
          show('unsupported', "This browser can't show notifications from the app. Use Chrome on Android.");
          return;
        }
        if (Notification.permission === 'denied') {
          show('blocked', 'Blocked in your browser settings.');
          return;
        }
        try {
          const reg = await navigator.serviceWorker.getRegistration('/');
          const sub = reg && Notification.permission === 'granted' ? await syncSubscription(reg, csrf, false) : null;
          if (sub) show('on', 'On for this phone.');
          else show('off', 'Off on this phone.');
        } catch {
          show('off', 'Off on this phone.');
        }
      } finally {
        refreshing = false;
      }
    }

    btnOn.addEventListener('click', async () => {
      busy(true);
      try {
        const permission = await Notification.requestPermission();
        if (permission === 'denied') {
          show('blocked', 'Blocked in your browser settings.');
          return;
        }
        if (permission !== 'granted') {
          show('off', 'Off on this phone. Tap Turn on and choose Allow.');
          return;
        }
        await syncSubscription(await registration(), csrf, true);
        show('on', 'On for this phone.');
      } catch {
        show('off', "Couldn't turn them on. Check your connection and try again.");
      } finally {
        busy(false);
      }
    });

    btnOff.addEventListener('click', async () => {
      busy(true);
      try {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (sub) {
          await postJson('/push/unsubscribe', csrf, { endpoint: sub.endpoint });
          await sub.unsubscribe();
        }
        show('off', 'Off on this phone.');
      } catch {
        status.textContent = "Couldn't turn them off. Try again.";
      } finally {
        busy(false);
      }
    });

    btnTest.addEventListener('click', async () => {
      busy(true);
      try {
        const r = await postJson('/push/test', csrf);
        status.textContent = r.sent > 0 ? 'Test sent. It should show up in a few seconds.' : "The test didn't go through. Try Turn off, then Turn on.";
      } catch (err) {
        status.textContent = err && err.status === 429
          ? 'That was a lot of tests. Try again in a few minutes.'
          : "Couldn't send a test. Try again.";
      } finally {
        busy(false);
      }
    });

    // Coming back from the phone's settings (notifications allowed or blocked there): look again.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refresh();
    });
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'notifications' }).then((p) => {
        p.addEventListener('change', () => void refresh());
      }, () => {});
    }

    void refresh();
  }
})();
