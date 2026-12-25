// Small pure helpers for app.js (no DOM, no page state), loaded just before it. The tests run
// this file on its own and compare amountCents with the server's parseAmount (src/money.ts).

(() => {
  'use strict';

  /**
   * What a person typed → integer cents, or null. The same rule as parseAmount on the server:
   * a currency sign first or last; the last "." or "," followed by one or two digits is the
   * decimal mark; before it, plain digits or groups of exactly three digits split by one other
   * mark ("," "." or a space). "1.234,56", "1,234.56", "1 234,56", "12,5", ",50" pass; a lone
   * "1.234" is refused (a thousand in euros, a typo in dollars); so is a lone "1,234" when
   * `currency` is 'EUR' (they write decimals with a comma), and a first group starting with 0
   * ("0,001", "000,500"). `currency`: the form's data-currency.
   */
  function amountCents(input, max = 10000000, allowZero = false, currency = undefined) {
    const s = String(input ?? '')
      .normalize('NFKC')
      .trim()
      .replace(/^[$€]\s*/, '')
      .replace(/\s*[$€]$/, '')
      .replace(/\s+/g, ' ');
    if (s === '') return null;
    const dec = /^(.*?)([.,])(\d{1,2})$/.exec(s);
    let whole = dec ? dec[1] : s;
    const frac = dec ? dec[3] : '';
    if (dec && whole === '') whole = '0';
    if (!/^\d+$/.test(whole)) {
      const g = /^\d{1,3}([., ])\d{3}(?:\1\d{3})*$/.exec(whole);
      if (!g) return null;
      if (dec && g[1] === dec[2]) return null;
      if (!dec && g[1] === '.' && whole.split('.').length === 2) return null;
      if (!dec && g[1] === ',' && currency === 'EUR' && whole.split(',').length === 2) return null;
      if (whole.startsWith('0')) return null;
      whole = whole.replace(/[., ]/g, '');
    }
    const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
    if (!Number.isSafeInteger(cents) || cents < (allowZero ? 0 : 1) || cents > max) return null;
    return cents;
  }

  /** Is (x, y) outside the box? A tap there on an open <dialog> landed on its backdrop. */
  function outside(rect, x, y) {
    return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
  }

  /** 'YYYY-MM-DD' for `date` in `timeZone` (the person's own zone), or null if it's unknown. */
  function dayIn(timeZone, date) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(date);
      const get = (type) => parts.find((p) => p.type === type)?.value;
      return `${get('year')}-${get('month')}-${get('day')}`;
    } catch {
      return null;
    }
  }

  /**
   * 'YYYY-MM-DD' `days` after `ymd` (negative: before), or null if `ymd` isn't a real day.
   * Worked out in UTC on the date alone, so no time zone or summer time can move it.
   */
  function shiftDay(ymd, days) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd ?? ''));
    if (!m) return null;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (d.toISOString().slice(0, 10) !== ymd) return null; // 2026-02-30 and the like
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  /** The longest a page may sit hidden before it's refreshed when it comes back. */
  const STALE_MS = 60 * 1000;

  /**
   * Coming back to the app: 'reload' when the day changed since the page was made (everything on
   * it is about another day), 'refresh' when it was hidden over a minute, else null.
   */
  function onResume({ hiddenAt, now, shownDay, today }) {
    if (shownDay && today && shownDay !== today) return 'reload';
    if (hiddenAt !== null && now - hiddenAt > STALE_MS) return 'refresh';
    return null;
  }

  globalThis.moneyLib = Object.freeze({ amountCents, outside, dayIn, shiftDay, onResume, STALE_MS });
})();
