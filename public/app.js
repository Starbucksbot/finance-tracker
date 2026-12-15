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

  // htmx put new content in the sheet → show it.
  document.addEventListener('htmx:afterSwap', (e) => {
    if (e.detail?.target?.id === 'sheet-body') openSheet();
  });

  // Server says the save worked (HX-Trigger: closeSheet).
  document.addEventListener('closeSheet', () => {
    closeSheet();
    const body = document.getElementById('sheet-body');
    if (body) body.innerHTML = '';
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
      if (!match && radio?.checked) radio.checked = false;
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
})();
