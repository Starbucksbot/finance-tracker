import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { MAX_SPLIT_PARTS, MIN_SPLIT_PARTS, type Category, type Entry } from '../db/repo.js';
import { parseAmount, centsToInput } from '../money.js';
import { REPEAT_OPTIONS, advance, scheduleFrom } from '../recurring.js';
import { dayLabel, isDate, monthLabel, nextMonth, prevMonth, shiftDay, shortDate, type Month } from '../months.js';
import { createUndoSigner } from '../undo.js';
import { isHtmx, notFound, renderError, renderSheet, safeBack, sheetFail, type RouteCtx } from './ctx.js';

/** Category chips and favorites look this far back. */
const USAGE_DAYS = 90;

/** Pages that listen for this event (HX-Trigger) reload their numbers. */
const CHANGED = 'entriesChanged';

const MSG = {
  type: 'Choose Expense or Income.',
  amount: 'Enter an amount like 12.50 (up to 100,000).',
  date: 'Pick a real date.',
  categoryId: 'Pick a category.',
  note: 'Keep the note under 200 characters.',
  repeat: 'Pick how often it repeats.',
  split: 'Split it into 2 to 6 parts, each with a category and an amount.',
} as const;
type Field = keyof typeof MSG;

const entrySchema = z.object({
  type: z.enum(['expense', 'income']),
  amount: z.string().transform((s, ctx) => {
    const cents = parseAmount(s);
    if (cents === null) {
      ctx.addIssue({ code: 'custom', message: 'bad amount' });
      return z.NEVER;
    }
    return cents;
  }),
  date: z.string().refine(isDate),
  categoryId: z.coerce.number().int().positive(),
  note: z.string().trim().max(200).default(''),
  // New entries only; '' (not sent, e.g. the edit form) means never.
  repeat: z.enum(['', 'never', 'monthly', 'weekly', 'biweekly']),
});

/** A split: the same fields without the one category (each part has its own). */
const splitSchema = entrySchema.omit({ categoryId: true });

export interface FormValues {
  type: string;
  amount: string;
  date: string;
  categoryId: string;
  note: string;
  repeat: string;
  /** '1' = the split rows are open (new entries only). */
  split: string;
  /** Split rows, by position: a category id and an amount each ('' when blank). */
  partCat: string[];
  partAmount: string[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A repeated form field (urlencoded: one value is a string, several an array), capped. */
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 20).map(str) : typeof v === 'string' ? [v] : []);

function readValues(body: Record<string, unknown>): FormValues {
  return {
    type: str(body['type']),
    amount: str(body['amount']),
    date: str(body['date']),
    categoryId: str(body['categoryId']),
    note: str(body['note']),
    repeat: str(body['repeat']),
    split: body['split'] === '1' ? '1' : '',
    partCat: strs(body['partCat']),
    partAmount: strs(body['partAmount']),
  };
}

/** Rows of an entry list: one entry, or the parts of a split that sit together in the list. */
export interface RowItem {
  splitId: string | null;
  totalCents: number;
  entries: Entry[];
}

export interface DayGroup {
  /** '' when the day carries on from the page before ("Show more"). */
  label: string;
  items: RowItem[];
}

/**
 * Newest-first entries → day groups, with the parts of a split that are next to each other in
 * one item. `prevDate`: the date of the row just before these (an appended page), so that
 * day's heading isn't repeated.
 */
export function groupByDay(entries: Entry[], today: string, prevDate = ''): DayGroup[] {
  const groups: DayGroup[] = [];
  let lastDate = prevDate;
  for (const e of entries) {
    if (e.date !== lastDate || groups.length === 0) {
      groups.push({ label: e.date === lastDate ? '' : dayLabel(e.date, today), items: [] });
      lastDate = e.date;
    }
    const items = (groups[groups.length - 1] as DayGroup).items;
    const last = items[items.length - 1];
    if (last && e.splitId !== null && last.splitId === e.splitId) {
      last.entries.push(e);
      last.totalCents += e.amountCents;
    } else {
      items.push({ splitId: e.splitId, totalCents: e.amountCents, entries: [e] });
    }
  }
  return groups;
}

/**
 * The split rows the form shows: always MAX_SPLIT_PARTS, the first `shown` visible (`extra`:
 * one more than are filled in — "Add a part" without JavaScript).
 */
function splitRows(values: FormValues, extra = false): { rows: Array<{ cat: string; amount: string }>; shown: number } {
  const rows = Array.from({ length: MAX_SPLIT_PARTS }, (_, i) => ({ cat: values.partCat[i] ?? '', amount: values.partAmount[i] ?? '' }));
  let filled = 0;
  rows.forEach((r, i) => {
    if (r.cat || r.amount) filled = i + 1;
  });
  return { rows, shown: Math.min(MAX_SPLIT_PARTS, Math.max(MIN_SPLIT_PARTS, filled + (extra ? 1 : 0))) };
}

export function entriesRouter(ctx: RouteCtx): Router {
  const { repo, today } = ctx;
  const router = Router();
  const monthFrom = ctx.monthOr;
  const undo = createUndoSigner(ctx.config.SESSION_SECRET, ctx.now);
  const since = (): string => shiftDay(today(), -USAGE_DAYS);

  const viewLocals = (month: Month): Record<string, unknown> => {
    const t = today();
    return {
      month,
      monthTitle: monthLabel(month),
      prev: prevMonth(month),
      next: nextMonth(month),
      totals: repo.monthTotals(month),
      groups: groupByDay(repo.listEntries(month), t),
    };
  };

  const renderPage = (res: Response, month: Month): void => {
    res.render('entries', { title: 'Entries', tab: 'entries', ...viewLocals(month) });
  };

  /**
   * Chips: active categories, plus the entry's own category if it has since been hidden.
   * Expense chips first (the default type), then income; within each, the ones the person used
   * most in the last 90 days first, then by name.
   */
  const pickerCategories = (keepId?: number): Category[] => {
    const list = repo.listCategories();
    if (keepId && !list.some((c) => c.id === keepId)) {
      const kept = repo.getCategory(keepId);
      if (kept) list.push(kept);
    }
    const use = repo.categoryUse(since());
    const byName = new Map(list.map((c, i) => [c.id, i])); // listCategories is name-ordered
    return list.sort((a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'expense' ? -1 : 1)
      || (use.get(b.id) ?? 0) - (use.get(a.id) ?? 0)
      || (byName.get(a.id) ?? 0) - (byName.get(b.id) ?? 0));
  };

  const formLocals = (
    month: Month,
    values: FormValues,
    errors: Partial<Record<Field, string>>,
    opts: { entryId?: number; back?: string | null; lastSaved?: string; morePart?: boolean } = {},
  ): Record<string, unknown> => {
    const { entryId } = opts;
    const back = opts.back ?? null;
    const current = entryId ? repo.getEntry(entryId) : undefined;
    const split = current?.splitId ? repo.splitTotal(current.splitId) : undefined;
    return {
      title: entryId ? 'Edit entry' : 'Add entry',
      tab: 'entries',
      month,
      entryId,
      action: entryId ? `/entries/${entryId}` : '/entries',
      values,
      errors,
      back,
      closeHref: back ?? `/entries?month=${month}`,
      lastSaved: opts.lastSaved ?? '',
      categories: pickerCategories(Number(values.categoryId) || undefined),
      repeatOptions: REPEAT_OPTIONS,
      // Editing one part of a split: only that part changes.
      splitOf: split ? `Part of a split of ${ctx.money(split.totalCents)}` : '',
      // Adding: the split rows (hidden until "Split" is tapped, or open after a failed save).
      splitOpen: !entryId && values.split === '1',
      ...(entryId ? {} : splitRows(values, opts.morePart)),
      addHref: newHref(values, back, true),
      singleHref: newHref(values, back, false),
      // Shortcuts only when adding; nothing stored, worked out from the last 90 days.
      favorites: entryId ? [] : repo.favorites(since()).map((f) => ({
        ...f,
        amount: centsToInput(f.amountCents),
        label: `${f.note || f.categoryName} · ${ctx.money(f.amountCents)}`,
      })),
      notes: repo.noteMemory(),
    };
  };

  const blank = (type: string, date: string, split = ''): FormValues =>
    ({ type, amount: '', date, categoryId: '', note: '', repeat: 'never', split, partCat: [], partAmount: [] });

  /** The no-JavaScript "Split" / "Don't split" links: the add form with the split rows open or not. */
  function newHref(values: FormValues, back: string | null, split: boolean): string {
    const q = new URLSearchParams({ type: values.type === 'income' ? 'income' : 'expense' });
    if (split) q.set('split', '1');
    if (isDate(values.date)) q.set('date', values.date);
    if (back) q.set('back', back);
    return `/add?${q.toString()}`;
  }

  /**
   * After a save, delete or undo. A plain browser goes back where it came from (303). htmx:
   * the sheet closes and a toast says what happened. On the Entries page (no `back`, or a back
   * to /entries) the list is swapped for the entry's month, as before; any other page reloads
   * its own numbers because it listens for CHANGED.
   */
  const finish = (req: Request, res: Response, toast: Record<string, unknown>, month: Month, back: string | null): void => {
    if (!isHtmx(req)) {
      res.redirect(303, back ?? `/entries?month=${month}`);
      return;
    }
    if (!back || /^\/entries(\?|$)/.test(back)) {
      res.set({
        'HX-Trigger': 'closeSheet',
        'HX-Retarget': '#entries-view',
        'HX-Reswap': 'outerHTML',
        'HX-Replace-Url': `/entries?month=${month}`,
      });
      res.render('partials/entries-saved', { ...viewLocals(month), toast: { back, ...toast } });
      return;
    }
    res.set({
      'HX-Trigger': JSON.stringify({ [CHANGED]: true, closeSheet: true }),
      'HX-Retarget': '#toast',
      'HX-Reswap': 'innerHTML',
    });
    res.render('partials/toast', { back, ...toast });
  };

  const backFrom = (v: unknown): string | null => safeBack(v);
  const body = (req: Request): Record<string, unknown> => (req.body ?? {}) as Record<string, unknown>;
  const savedText = (amountCents: number, categoryId: number): string =>
    `Saved · ${ctx.money(amountCents)} ${repo.getCategory(categoryId)?.name ?? ''}`.trim();

  router.get('/entries', (req, res) => {
    renderPage(res, monthFrom(req.query['month']));
  });

  router.get('/entries/new', (req, res) => {
    const month = monthFrom(req.query['month']);
    const t = today();
    const date = t.startsWith(month) ? t : `${month}-01`;
    renderSheet(req, res, 'entry-form', formLocals(month, blank('expense', date), {}, { back: backFrom(req.query['back']) }));
  });

  /** The quick-add form: the sheet over any page (htmx), or a page of its own. */
  router.get('/add', (req, res) => {
    const t = today();
    const type = req.query['type'] === 'income' ? 'income' : 'expense';
    const qd = req.query['date'];
    const date = typeof qd === 'string' && isDate(qd) ? qd : t;
    // ?saved=<id>: "Save & add another" without JavaScript — show what was just saved (own entries only)
    const savedId = typeof req.query['saved'] === 'string' && /^\d{1,15}$/.test(req.query['saved']) ? Number(req.query['saved']) : 0;
    const saved = savedId > 0 ? repo.getEntry(savedId) : undefined;
    const split = saved?.splitId ? repo.splitTotal(saved.splitId) : undefined;
    const lastSaved = split ? `Saved · ${ctx.money(split.totalCents)} split ${split.parts} ways`
      : saved && saved.categoryId !== null ? savedText(saved.amountCents, saved.categoryId) : '';
    const splitOpen = req.query['split'] === '1' ? '1' : '';
    renderSheet(req, res, 'entry-form', formLocals(date.slice(0, 7), blank(type, date, splitOpen), {}, { back: backFrom(req.query['back']), lastSaved }));
  });

  const collect = (issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>, errors: Partial<Record<Field, string>>): void => {
    for (const issue of issues) {
      const f = issue.path[0] as Field | undefined;
      if (f && f in MSG) errors[f] = MSG[f];
    }
  };
  const wrongKind = (kind: string): string => `That category is for ${kind === 'income' ? 'income' : 'expenses'}.`;

  /** Validate a submitted entry; on failure render the form again with messages (400). */
  const parse = (req: Request, res: Response, month: Month, entryId?: number) => {
    const values = readValues(body(req));
    const errors: Partial<Record<Field, string>> = {};
    const parsed = entrySchema.safeParse(values);
    if (!parsed.success) {
      collect(parsed.error.issues, errors);
    } else {
      const cat = repo.getCategory(parsed.data.categoryId);
      const existing = entryId ? repo.getEntry(entryId) : undefined;
      const usable = cat && (!cat.archived || existing?.categoryId === cat.id);
      if (!cat || !usable) errors.categoryId = MSG.categoryId;
      else if (cat.kind !== parsed.data.type) errors.categoryId = wrongKind(cat.kind);
      // The parts of a split stay one kind: a part can change category, not become income.
      if (existing?.splitId && parsed.data.type !== existing.categoryKind) {
        errors.type = `This is part of a split of ${existing.categoryKind === 'income' ? 'income' : 'spending'}; it stays ${existing.categoryKind === 'income' ? 'Income' : 'Expense'}.`;
      }
    }
    if (parsed.success && Object.keys(errors).length === 0) {
      return { ok: true as const, data: parsed.data };
    }
    sheetFail(req, res, 'entry-form', formLocals(month, values, errors, { entryId, back: backFrom(body(req)['back']) }));
    return { ok: false as const };
  };

  /**
   * Validate a new split: the shared fields, then 2–6 filled rows (fully blank rows are
   * skipped), each an active category of the entry's type and an amount, adding up exactly to
   * the total. The last row's amount may be left empty: it takes what the others leave. On failure the form comes back with the rows open (400).
   */
  const parseSplit = (req: Request, res: Response, month: Month) => {
    const values = readValues(body(req));
    const errors: Partial<Record<Field, string>> = {};
    const parsed = splitSchema.safeParse(values);
    if (!parsed.success) collect(parsed.error.issues, errors);
    // (shown with the split rows: Repeat is hidden while splitting)
    else if (parsed.data.repeat !== '' && parsed.data.repeat !== 'never') errors.split = "A split can't repeat. Add it without splitting to make it repeat.";
    const n = Math.max(values.partCat.length, values.partAmount.length);
    const rows: Array<{ cat: string; amount: string }> = [];
    for (let i = 0; i < n; i++) {
      const cat = (values.partCat[i] ?? '').trim();
      const amount = (values.partAmount[i] ?? '').trim();
      if (cat || amount) rows.push({ cat, amount });
    }
    const parts: Array<{ categoryId: number; amountCents: number }> = [];
    if (rows.length < MIN_SPLIT_PARTS || rows.length > MAX_SPLIT_PARTS) {
      errors.split ??= MSG.split;
    } else if (!errors.split) {
      for (const [i, r] of rows.entries()) {
        // An empty last part takes what's left (the form shows it as that box's placeholder).
        const rest = parsed.success ? parsed.data.amount - parts.reduce((t, p) => t + p.amountCents, 0) : 0;
        const cents = r.amount === '' && i === rows.length - 1 && rest > 0 ? rest : parseAmount(r.amount);
        const cat = /^\d{1,15}$/.test(r.cat) ? repo.getCategory(Number(r.cat)) : undefined;
        if (!cat || cat.archived) errors.split = `Part ${i + 1}: pick a category.`;
        else if (parsed.success && cat.kind !== parsed.data.type) errors.split = `Part ${i + 1}: ${wrongKind(cat.kind)}`;
        else if (cents === null) errors.split = `Part ${i + 1}: enter an amount like 12.50.`;
        if (errors.split) break;
        parts.push({ categoryId: (cat as Category).id, amountCents: cents as number });
      }
      if (!errors.split && parsed.success) {
        const sum = parts.reduce((t, p) => t + p.amountCents, 0);
        if (sum !== parsed.data.amount) {
          errors.split = `The parts add up to ${ctx.money(sum)}, not ${ctx.money(parsed.data.amount)}.`
            + (sum < parsed.data.amount ? ` ${ctx.money(parsed.data.amount - sum)} is left.` : ` That's ${ctx.money(sum - parsed.data.amount)} too much.`);
        }
      }
    }
    if (parsed.success && Object.keys(errors).length === 0) {
      return { ok: true as const, data: { ...parsed.data, parts } };
    }
    sheetFail(req, res, 'entry-form', formLocals(month, { ...values, split: '1' }, errors, { back: backFrom(body(req)['back']) }));
    return { ok: false as const };
  };

  /** "Save & add another": same type and date, empty amount and note, the last save shown. */
  const another = (req: Request, res: Response, d: { type: string; date: string }, newId: number, saved: string, back: string | null): void => {
    if (!isHtmx(req)) {
      const q = new URLSearchParams({ type: d.type, date: d.date, saved: String(newId), ...(back ? { back } : {}) });
      res.redirect(303, `/add?${q.toString()}`);
      return;
    }
    res.set('HX-Trigger', JSON.stringify({ [CHANGED]: true }));
    res.render('partials/entry-form', formLocals(d.date.slice(0, 7), blank(d.type, d.date), {}, { back, lastSaved: saved }));
  };

  router.post('/entries', (req, res) => {
    const month = monthFrom(body(req)['month']);
    const back = backFrom(body(req)['back']);
    if (body(req)['split'] === '1' && body(req)['addPart'] === '1') {
      // "Add a part" without JavaScript: the same form, one more row, nothing saved.
      renderSheet(req, res, 'entry-form', formLocals(month, readValues(body(req)), {}, { back, morePart: true }));
      return;
    }
    if (body(req)['split'] === '1') {
      const sp = parseSplit(req, res, month);
      if (!sp.ok) return;
      const d = sp.data;
      const { ids } = repo.createSplit({ date: d.date, note: d.note, parts: d.parts });
      const saved = `Saved · ${ctx.money(d.amount)} split ${d.parts.length} ways`;
      if (body(req)['another'] === '1') {
        another(req, res, d, ids[0] as number, saved, back);
        return;
      }
      finish(req, res, { message: saved }, d.date.slice(0, 7), back);
      return;
    }
    const r = parse(req, res, month);
    if (!r.ok) return;
    const d = r.data;
    const newId = repo.createEntry({ date: d.date, amountCents: d.amount, categoryId: d.categoryId, note: d.note });
    if (d.repeat !== '' && d.repeat !== 'never') {
      // The entry is the first occurrence; the rule starts at the next one.
      const schedule = scheduleFrom(d.repeat, d.date);
      const r = repo.createRecurring({
        kind: d.type, amountCents: d.amount, categoryId: d.categoryId, note: d.note, ...schedule, nextDate: advance(schedule, d.date),
      });
      if (!r.ok) throw new Error(`repeating rule not saved: ${r.error}`); // validated above; can't happen
      repo.postRecurring(ctx.today()); // a back-dated start: the dates already due show up right away
    }
    const saved = savedText(d.amount, d.categoryId);
    if (body(req)['another'] === '1') {
      another(req, res, d, newId, saved, back);
      return;
    }
    finish(req, res, { message: saved }, d.date.slice(0, 7), back);
  });

  /** Undo a delete: the signed values come back; only the person who deleted it, within 10 min. */
  router.post('/entries/undo', (req, res) => {
    const back = backFrom(body(req)['back']);
    const ticket = undo.verify(body(req)['token'], ctx.userId());
    const e = ticket?.entry;
    if (!ticket || !e || !repo.restoreEntry(e, ticket.nonce)) {
      if (isHtmx(req)) {
        res.status(400).set({ 'HX-Retarget': '#toast', 'HX-Reswap': 'innerHTML' })
          .render('partials/toast', { message: "Couldn't undo that.", back });
      } else {
        renderError(res, 400, "Couldn't undo", 'That undo has expired or was already used.');
      }
      return;
    }
    finish(req, res, { message: `Restored · ${ctx.money(e.amountCents)} ${repo.getCategory(e.categoryId)?.name ?? ''}`.trim() },
      e.date.slice(0, 7), back);
  });

  const entryOr404 = (req: Request, res: Response): Entry | undefined => {
    const id = Number(req.params['id']);
    const entry = Number.isInteger(id) ? repo.getEntry(id) : undefined;
    if (!entry) notFound(res, 'entry');
    return entry;
  };

  router.get('/entries/:id/edit', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    const month = monthFrom(req.query['month'] ?? e.date.slice(0, 7));
    renderSheet(req, res, 'entry-form', formLocals(month, {
      type: e.categoryKind,
      amount: centsToInput(e.amountCents),
      date: e.date,
      categoryId: String(e.categoryId),
      note: e.note,
      repeat: '',
      split: '',
      partCat: [],
      partAmount: [],
    }, {}, { entryId: e.id, back: backFrom(req.query['back']) }));
  });

  router.post('/entries/:id', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    const month = monthFrom(body(req)['month']);
    const r = parse(req, res, month, e.id);
    if (!r.ok) return;
    if (!repo.updateEntry(e.id, { date: r.data.date, amountCents: r.data.amount, categoryId: r.data.categoryId, note: r.data.note })) {
      // e.g. income picked for spending that was on a card: nothing was saved, so don't say it was.
      renderError(res, 400, "Couldn't save", "That change doesn't fit this entry. Go back and pick another category.");
      return;
    }
    finish(req, res, { message: savedText(r.data.amount, r.data.categoryId) },
      r.data.date.slice(0, 7), backFrom(body(req)['back']));
  });

  /** Without JavaScript a delete still asks first (there is no Undo toast to catch a slip). */
  router.get('/entries/:id/delete', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    renderSheet(req, res, 'entry-delete', {
      title: 'Delete entry',
      tab: 'entries',
      entry: e,
      when: shortDate(e.date),
      month: monthFrom(req.query['month'] ?? e.date.slice(0, 7)),
      back: backFrom(req.query['back']),
    });
  });

  /** Deletes straight away; htmx gets a toast with Undo (a signed copy of the entry). */
  router.post('/entries/:id/delete', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    const gone = repo.deleteEntryForUndo(e.id);
    if (!gone) {
      notFound(res, 'entry');
      return;
    }
    const month = monthFrom(body(req)['month'] ?? e.date.slice(0, 7));
    finish(req, res, { message: 'Deleted', undoToken: undo.sign(ctx.userId(), gone) }, month, backFrom(body(req)['back']));
  });

  return router;
}
