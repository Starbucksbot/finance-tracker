import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Category, Entry } from '../db/repo.js';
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

export interface FormValues {
  type: string;
  amount: string;
  date: string;
  categoryId: string;
  note: string;
  repeat: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function readValues(body: Record<string, unknown>): FormValues {
  return {
    type: str(body['type']),
    amount: str(body['amount']),
    date: str(body['date']),
    categoryId: str(body['categoryId']),
    note: str(body['note']),
    repeat: str(body['repeat']),
  };
}

function groupByDay(entries: Entry[], today: string): Array<{ label: string; entries: Entry[] }> {
  const groups: Array<{ label: string; entries: Entry[] }> = [];
  let lastDate = '';
  for (const e of entries) {
    if (e.date !== lastDate) {
      groups.push({ label: dayLabel(e.date, today), entries: [] });
      lastDate = e.date;
    }
    groups[groups.length - 1]?.entries.push(e);
  }
  return groups;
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
    opts: { entryId?: number; back?: string | null; lastSaved?: string } = {},
  ): Record<string, unknown> => {
    const { entryId } = opts;
    const back = opts.back ?? null;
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
      // Shortcuts only when adding; nothing stored, worked out from the last 90 days.
      favorites: entryId ? [] : repo.favorites(since()).map((f) => ({
        ...f,
        amount: centsToInput(f.amountCents),
        label: `${f.note || f.categoryName} · ${ctx.money(f.amountCents)}`,
      })),
      notes: repo.noteMemory(),
    };
  };

  const blank = (type: string, date: string): FormValues => ({ type, amount: '', date, categoryId: '', note: '', repeat: 'never' });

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
    const lastSaved = saved && saved.categoryId !== null ? savedText(saved.amountCents, saved.categoryId) : '';
    renderSheet(req, res, 'entry-form', formLocals(date.slice(0, 7), blank(type, date), {}, { back: backFrom(req.query['back']), lastSaved }));
  });

  /** Validate a submitted entry; on failure render the form again with messages (400). */
  const parse = (req: Request, res: Response, month: Month, entryId?: number) => {
    const values = readValues(body(req));
    const errors: Partial<Record<Field, string>> = {};
    const parsed = entrySchema.safeParse(values);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const f = issue.path[0] as Field | undefined;
        if (f && f in MSG) errors[f] = MSG[f];
      }
    } else {
      const cat = repo.getCategory(parsed.data.categoryId);
      const existing = entryId ? repo.getEntry(entryId) : undefined;
      const usable = cat && (!cat.archived || existing?.categoryId === cat.id);
      if (!cat || !usable) errors.categoryId = MSG.categoryId;
      else if (cat.kind !== parsed.data.type) errors.categoryId = `That category is for ${cat.kind === 'income' ? 'income' : 'expenses'}.`;
    }
    if (parsed.success && Object.keys(errors).length === 0) {
      return { ok: true as const, data: parsed.data };
    }
    sheetFail(req, res, 'entry-form', formLocals(month, values, errors, { entryId, back: backFrom(body(req)['back']) }));
    return { ok: false as const };
  };

  router.post('/entries', (req, res) => {
    const month = monthFrom(body(req)['month']);
    const back = backFrom(body(req)['back']);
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
      // Save & add another: same type and date, empty amount and note, the last save shown.
      if (!isHtmx(req)) {
        const q = new URLSearchParams({ type: d.type, date: d.date, saved: String(newId), ...(back ? { back } : {}) });
        res.redirect(303, `/add?${q.toString()}`);
        return;
      }
      res.set('HX-Trigger', JSON.stringify({ [CHANGED]: true }));
      res.render('partials/entry-form', formLocals(d.date.slice(0, 7), blank(d.type, d.date), {}, { back, lastSaved: saved }));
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
