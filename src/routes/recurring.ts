import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Category, RecurringRule } from '../db/repo.js';
import { centsToInput, parseAmount } from '../money.js';
import { isDate, shortDate } from '../months.js';
import { CADENCES, REPEAT_OPTIONS, scheduleFrom, scheduleLabel } from '../recurring.js';
import { notFound, renderSheet, sheetDone, sheetFail, type RouteCtx } from './ctx.js';

const MSG = {
  amount: 'Enter an amount like 12.50 (up to 100,000).',
  categoryId: 'Pick a category.',
  note: 'Keep the note under 200 characters.',
  cadence: 'Pick how often it repeats.',
  nextDate: 'Pick a real date.',
  past: 'Pick today or a later date.',
} as const;
type Field = keyof typeof MSG;
type Errors = Partial<Record<Field | 'form', string>>;

const editSchema = z.object({
  amount: z.string().transform((s, ctx) => {
    const cents = parseAmount(s);
    if (cents === null) {
      ctx.addIssue({ code: 'custom', message: 'bad amount' });
      return z.NEVER;
    }
    return cents;
  }),
  categoryId: z.string(),
  note: z.string().trim().max(200),
  cadence: z.enum(CADENCES),
  nextDate: z.string().refine(isDate),
});

interface Values {
  amount: string;
  categoryId: string;
  note: string;
  cadence: string;
  nextDate: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** "Groceries", or "Add to Rainy day" for a deposit rule. */
export const ruleTitle = (r: Pick<RecurringRule, 'kind' | 'accountName' | 'categoryName'>): string =>
  r.kind === 'deposit' ? `Add to ${r.accountName ?? 'savings'}` : (r.categoryName ?? 'Entry');

export function recurringRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  const viewLocals = (): Record<string, unknown> => ({
    rules: repo.listRecurring().map((r) => ({
      ...r,
      title: ruleTitle(r),
      schedule: scheduleLabel(r),
      next: shortDate(r.nextDate) + (r.nextDate.slice(0, 4) === ctx.today().slice(0, 4) ? '' : `, ${r.nextDate.slice(0, 4)}`),
    })),
  });

  const done = (req: Request, res: Response): void =>
    sheetDone(req, res, { view: 'recurring-view', locals: viewLocals(), url: '/recurring' });

  router.get('/recurring', (_req, res) => {
    res.render('recurring', { title: 'Repeating', tab: 'more', ...viewLocals() });
  });

  const ruleOr404 = (req: Request, res: Response): RecurringRule | undefined => {
    const id = Number(req.params['id']);
    const r = Number.isInteger(id) ? repo.getRecurring(id) : undefined;
    if (!r) notFound(res, 'repeating entry');
    return r;
  };

  /** Chips: active categories of the rule's kind, plus its own one if it has since been hidden. */
  const pickerCategories = (r: RecurringRule): Category[] => {
    if (r.kind === 'deposit') return [];
    const list = repo.listCategories({ kind: r.kind });
    if (r.categoryId && !list.some((c) => c.id === r.categoryId)) {
      const kept = repo.getCategory(r.categoryId);
      if (kept) list.push(kept);
    }
    return list;
  };

  const formLocals = (r: RecurringRule, values: Values, errors: Errors): Record<string, unknown> => ({
    title: 'Repeating entry',
    tab: 'more',
    rule: r,
    ruleTitle: ruleTitle(r),
    schedule: scheduleLabel(r),
    values,
    errors,
    categories: pickerCategories(r),
    cadences: REPEAT_OPTIONS.filter((o) => o.value !== 'never'),
    today: ctx.today(),
  });

  router.get('/recurring/:id/edit', (req, res) => {
    const r = ruleOr404(req, res);
    if (!r) return;
    renderSheet(req, res, 'recurring-form', formLocals(r, {
      amount: centsToInput(r.amountCents),
      categoryId: r.categoryId === null ? '' : String(r.categoryId),
      note: r.note,
      cadence: r.cadence,
      nextDate: r.nextDate,
    }, {}));
  });

  router.post('/recurring/:id', (req, res) => {
    const r = ruleOr404(req, res);
    if (!r) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const values: Values = {
      amount: str(b['amount']),
      categoryId: r.kind === 'deposit' ? '' : str(b['categoryId']),
      note: str(b['note']),
      cadence: str(b['cadence']),
      nextDate: str(b['nextDate']),
    };
    const errors: Errors = {};
    const p = editSchema.safeParse(values);
    if (!p.success) {
      for (const i of p.error.issues) {
        const f = String(i.path[0] ?? '') as Field;
        if (f in MSG && !errors[f]) errors[f] = MSG[f];
      }
    }
    let categoryId: number | undefined;
    if (r.kind !== 'deposit') {
      categoryId = Number(values.categoryId);
      const cat = Number.isInteger(categoryId) && categoryId > 0 ? repo.getCategory(categoryId) : undefined;
      if (!cat || cat.kind !== r.kind || (cat.archived && cat.id !== r.categoryId)) errors.categoryId = MSG.categoryId;
    }
    // A past date would post every occurrence since then at once. A paused rule keeps its old
    // date (Resume moves it forward without posting the missed ones), so an unchanged date is fine.
    const keptWhilePaused = r.paused && p.success && p.data.nextDate === r.nextDate;
    if (p.success && p.data.nextDate < ctx.today() && !keptWhilePaused) errors.nextDate = MSG.past;
    if (!p.success || Object.keys(errors).length > 0) {
      return sheetFail(req, res, 'recurring-form', formLocals(r, values, errors));
    }
    const d = p.data;
    // Same schedule and date: keep the rule's own day (the 31st stays the 31st after Feb 28).
    const day = d.cadence === r.cadence && d.nextDate === r.nextDate ? r.day : scheduleFrom(d.cadence, d.nextDate).day;
    const result = repo.updateRecurring(r.id, {
      amountCents: d.amount,
      ...(categoryId === undefined ? {} : { categoryId }),
      note: d.note,
      cadence: d.cadence,
      day,
      nextDate: d.nextDate,
    });
    if (!result.ok) {
      return sheetFail(req, res, 'recurring-form', formLocals(r, values, result.error === 'not_found' ? { categoryId: MSG.categoryId } : { amount: MSG.amount }));
    }
    done(req, res);
  });

  for (const action of ['pause', 'resume'] as const) {
    router.post(`/recurring/:id/${action}`, (req, res) => {
      const r = ruleOr404(req, res);
      if (!r) return;
      repo.setPaused(r.id, action === 'pause', ctx.today());
      done(req, res);
    });
  }

  router.get('/recurring/:id/delete', (req, res) => {
    const r = ruleOr404(req, res);
    if (!r) return;
    renderSheet(req, res, 'recurring-delete', { title: 'Stop repeating?', tab: 'more', rule: r, ruleTitle: ruleTitle(r), schedule: scheduleLabel(r) });
  });

  router.post('/recurring/:id/delete', (req, res) => {
    const r = ruleOr404(req, res);
    if (!r) return;
    repo.deleteRecurring(r.id);
    done(req, res);
  });

  return router;
}
