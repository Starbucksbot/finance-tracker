import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Category, Entry } from '../db/repo.js';
import { parseAmount, centsToInput } from '../money.js';
import {
  currentMonth, dayLabel, isDate, isMonth, monthLabel, nextMonth, prevMonth, shortDate, todayIn,
  type Month,
} from '../months.js';
import { isHtmx, renderSheet, type RouteCtx } from './ctx.js';

const MSG = {
  type: 'Choose Expense or Income.',
  amount: 'Enter an amount like 12.50 (up to 100,000).',
  date: 'Pick a real date.',
  categoryId: 'Pick a category.',
  note: 'Keep the note under 200 characters.',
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
});

export interface FormValues {
  type: string;
  amount: string;
  date: string;
  categoryId: string;
  note: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function readValues(body: Record<string, unknown>): FormValues {
  return {
    type: str(body['type']),
    amount: str(body['amount']),
    date: str(body['date']),
    categoryId: str(body['categoryId']),
    note: str(body['note']),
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
  const { config, repo } = ctx;
  const router = Router();
  const today = (): string => todayIn(config.TZ, new Date(ctx.now()));
  const monthFrom = (v: unknown): Month => (typeof v === 'string' && isMonth(v) ? v : currentMonth(config.TZ, new Date(ctx.now())));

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

  /** Chips: active categories, plus the entry's own category if it has since been hidden. */
  const pickerCategories = (keepId?: number): Category[] => {
    const list = repo.listCategories();
    if (keepId && !list.some((c) => c.id === keepId)) {
      const kept = repo.getCategory(keepId);
      if (kept) list.push(kept);
    }
    // Expense chips first (the default tab), then income.
    return list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'expense' ? -1 : 1));
  };

  const formLocals = (
    month: Month,
    values: FormValues,
    errors: Partial<Record<Field, string>>,
    entryId?: number,
  ): Record<string, unknown> => ({
    title: entryId ? 'Edit entry' : 'Add entry',
    tab: 'entries',
    month,
    entryId,
    action: entryId ? `/entries/${entryId}` : '/entries',
    values,
    errors,
    categories: pickerCategories(Number(values.categoryId) || undefined),
  });

  /** Success: show the refreshed month; for htmx also close the sheet. */
  const done = (req: Request, res: Response, entryDate: string): void => {
    const month = entryDate.slice(0, 7);
    if (isHtmx(req)) {
      res.set({ 'HX-Trigger': 'closeSheet', 'HX-Replace-Url': `/entries?month=${month}` });
      res.render('partials/entries-view', viewLocals(month));
    } else {
      res.redirect(303, `/entries?month=${month}`);
    }
  };

  router.get('/entries', (req, res) => {
    renderPage(res, monthFrom(req.query['month']));
  });

  router.get('/entries/new', (req, res) => {
    const month = monthFrom(req.query['month']);
    const t = today();
    const date = t.startsWith(month) ? t : `${month}-01`;
    renderSheet(req, res, 'entry-form', formLocals(month, { type: 'expense', amount: '', date, categoryId: '', note: '' }, {}));
  });

  /** Validate a submitted entry; on failure render the form again with messages (400). */
  const parse = (req: Request, res: Response, month: Month, entryId?: number) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const values = readValues(body);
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
    if (isHtmx(req)) res.set({ 'HX-Retarget': '#sheet-body', 'HX-Reswap': 'innerHTML' });
    renderSheet(req, res, 'entry-form', formLocals(month, values, errors, entryId), 400);
    return { ok: false as const };
  };

  router.post('/entries', (req, res) => {
    const month = monthFrom((req.body as Record<string, unknown>)['month']);
    const r = parse(req, res, month);
    if (!r.ok) return;
    const d = r.data;
    repo.createEntry({ date: d.date, amountCents: d.amount, categoryId: d.categoryId, note: d.note });
    done(req, res, d.date);
  });

  const entryOr404 = (req: Request, res: Response): Entry | undefined => {
    const id = Number(req.params['id']);
    const entry = Number.isInteger(id) ? repo.getEntry(id) : undefined;
    if (!entry) {
      res.status(404).render('error', { title: 'Not found', message: "We couldn't find that entry.", signedIn: true });
    }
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
    }, {}, e.id));
  });

  router.post('/entries/:id', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    const month = monthFrom((req.body as Record<string, unknown>)['month']);
    const r = parse(req, res, month, e.id);
    if (!r.ok) return;
    repo.updateEntry(e.id, { date: r.data.date, amountCents: r.data.amount, categoryId: r.data.categoryId, note: r.data.note });
    done(req, res, r.data.date);
  });

  router.get('/entries/:id/delete', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    renderSheet(req, res, 'entry-delete', {
      title: 'Delete entry',
      tab: 'entries',
      entry: e,
      when: shortDate(e.date),
      month: monthFrom(req.query['month'] ?? e.date.slice(0, 7)),
    });
  });

  router.post('/entries/:id/delete', (req, res) => {
    const e = entryOr404(req, res);
    if (!e) return;
    repo.deleteEntry(e.id);
    done(req, res, monthFrom((req.body as Record<string, unknown>)['month'] ?? e.date.slice(0, 7)) + '-01');
  });

  return router;
}
