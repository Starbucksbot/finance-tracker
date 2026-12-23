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
