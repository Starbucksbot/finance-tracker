// All page behaviour lives here: the CSP forbids inline scripts and handlers.

(() => {
  'use strict';

  const sheet = () => document.getElementById('sheet');

  function openSheet() {
    const dlg = sheet();
    if (dlg && !dlg.open) dlg.showModal();
  }

  function closeSheet() {
    const dlg = sheet();
    if (dlg && dlg.open) dlg.close();
  }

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
    if (target.closest('[data-close-sheet]') && sheet()?.open) {
      e.preventDefault();
      closeSheet();
    } else if (target === sheet()) {
      closeSheet();
    }
  });

  // htmx put new content in the sheet → show it (and focus the amount after "add another").
  document.addEventListener('htmx:afterSwap', (e) => {
    if (e.detail?.target?.id !== 'sheet-body') return;
    const wasOpen = sheet()?.open;
    openSheet();
    if (wasOpen) e.detail.target.querySelector('[autofocus]')?.focus();
  });

  // Server says the save worked (HX-Trigger: closeSheet). The sheet's content is cleared a
  // moment later: other events from the same response still bubble up from the form in it.
  document.addEventListener('closeSheet', () => {
    closeSheet();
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
    if (!sheet()?.open) focusUndo();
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

  // Expense/Income toggle shows only the matching category chips.
  document.addEventListener('change', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.name !== 'type') return;
    const form = input.form;
    if (!form) return;
    for (const chip of form.querySelectorAll('.chip[data-kind]')) {
      const match = chip.getAttribute('data-kind') === input.value;
      chip.hidden = !match;
      const radio = chip.querySelector('input');
      if (!match && radio?.checked) {
        radio.checked = false;
        delete form.dataset.catPicked;
      }
    }
  });

  // ---- entry form: split across categories ----

  /** "12.50", "12,5", "$1 234,56" → cents, or null (the server checks again, exactly). */
  function cents(text) {
    let s = String(text || '').replace(/[\s$€]/g, '');
    if (!s) return null;
    if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    return Math.round(Number(s) * 100);
  }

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
