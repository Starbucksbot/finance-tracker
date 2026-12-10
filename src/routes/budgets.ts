import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { BudgetRow, BudgetStatus } from '../db/repo.js';
import { centsToInput, formatCents, parseAmount } from '../money.js';
import { currentMonth, isMonth, monthLabel, monthName, nextMonth, prevMonth, type Month } from '../months.js';
import { isHtmx, type RouteCtx } from './ctx.js';

const LIMIT_ERROR = 'Enter an amount like 400 (up to 100,000).';

const postSchema = z.object({
  categoryId: z.coerce.number().int().positive(),
  month: z.string().refine(isMonth),
  action: z.enum(['save', 'clear']).default('save'),
  limit: z.string().default(''),
});

export interface RowVM extends BudgetRow {
  /** 0–100 for the <progress> element. */
  pct: number;
  tone: BudgetStatus;
  label: string;
  side: string;
  plainLimit: string;
  /** "1,200" — for the limit button. */
  limitShort: string;
  /** Real percentage used (can exceed 100) for screen readers. */
  usedPct: number;
}

export function budgetsRouter(ctx: RouteCtx): Router {
  const { repo, config } = ctx;
  const router = Router();
  const money = (c: number): string => formatCents(c, config.CURRENCY);
  const nowMonth = (): Month => currentMonth(config.TZ, new Date(ctx.now()));
  const monthFrom = (v: unknown): Month => (typeof v === 'string' && isMonth(v) ? v : nowMonth());

  function present(r: BudgetRow): RowVM {
    const pct = r.ratio === null ? 0 : Math.min(100, Math.round(r.ratio * 100));
    const left = (r.limitCents ?? 0) - r.spentCents;
    let label: string;
    let side = '';
    switch (r.status) {
      case 'ok': label = `On track: ${money(left)} left`; side = `${money(r.spentCents)} spent`; break;
      case 'warn': label = `Almost there: ${money(left)} left`; side = `${money(r.spentCents)} spent`; break;
      case 'over': label = `Over by ${money(-left)}`; side = `${money(r.spentCents)} spent`; break;
      default: label = `${money(r.spentCents)} spent, no limit`;
    }
    return { ...r, pct, tone: r.status, label, side, plainLimit: r.limitCents === null ? '' : centsToInput(r.limitCents),
      limitShort: r.limitCents === null ? '' : new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(r.limitCents / 100),
      usedPct: r.ratio === null ? 0 : Math.round(r.ratio * 100) };
  }

  function viewLocals(month: Month, notice = ''): Record<string, unknown> {
    const rows = repo.budgetProgress(month).map(present);
    const limited = rows.filter((r) => r.limitCents !== null);
    const limit = limited.reduce((s, r) => s + (r.limitCents ?? 0), 0);
    const spent = limited.reduce((s, r) => s + r.spentCents, 0);
    const prev = prevMonth(month);
    const totalTone: BudgetStatus = limit === 0 ? 'none' : spent / limit > 1 ? 'over' : spent / limit >= 0.8 ? 'warn' : 'ok';
    return {
      month,
      monthTitle: monthLabel(month),
      prev,
      next: nextMonth(month),
      prevName: monthName(prev),
      rows,
      hasLimits: limited.length > 0,
      canCopy: repo.budgetProgress(prev).some((r) => r.limitCents !== null),
      total: limit === 0 ? null : { limit, spent, pct: Math.min(100, Math.round((spent / limit) * 100)), tone: totalTone },
      notice,
    };
  }

  const rowOr404 = (req: Request, res: Response, month: Month, id: number): RowVM | undefined => {
    const row = repo.budgetProgress(month).find((r) => r.categoryId === id);
    if (!row) {
      res.status(404).render('error', { title: 'Not found', message: "We couldn't find that category." });
      return undefined;
    }
    return present(row);
  };

  router.get('/budgets', (req, res) => {
    const month = monthFrom(req.query['month']);
    const copied = Number(req.query['copied']);
    const notice = Number.isInteger(copied) && copied >= 0 && req.query['copied'] !== undefined
      ? copyNotice(copied, month)
      : '';
    const editId = Number(req.query['edit']);
    res.render('budgets', {
      title: 'Budgets',
      tab: 'budgets',
      editId: Number.isInteger(editId) ? editId : 0,
      error: '',
      ...viewLocals(month, notice),
    });
  });

  function copyNotice(n: number, month: Month): string {
    return n > 0
      ? `Copied ${n} ${n === 1 ? 'limit' : 'limits'} from ${monthName(prevMonth(month))}.`
      : `Nothing new to copy from ${monthName(prevMonth(month))}.`;
  }

  // ---- htmx row fragments (plain browsers use /budgets?edit=ID instead) ----
  router.get('/budgets/:id/edit', (req, res) => {
    const month = monthFrom(req.query['month']);
    const id = Number(req.params['id']);
    if (!isHtmx(req)) return res.redirect(302, `/budgets?month=${month}&edit=${id}`);
    const r = rowOr404(req, res, month, id);
    if (r) res.render('partials/budget-row', { r, month, editing: true, error: '' });
  });

  router.get('/budgets/:id/row', (req, res) => {
    const month = monthFrom(req.query['month']);
    const id = Number(req.params['id']);
    if (!isHtmx(req)) return res.redirect(302, `/budgets?month=${month}`);
    const r = rowOr404(req, res, month, id);
    if (r) res.render('partials/budget-row', { r, month, editing: false, error: '' });
  });

  router.post('/budgets', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = postSchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).render('error', { title: 'Something is off', message: "That didn't look right. Go back and try again." });
      return;
    }
    const { categoryId, month, action, limit } = parsed.data;
    const cat = repo.getCategory(categoryId);
    if (!cat || cat.kind !== 'expense') {
      res.status(400).render('error', { title: 'Something is off', message: 'Budgets are for spending categories only.' });
      return;
    }

    if (action === 'clear') {
      repo.clearBudget(categoryId, month);
    } else {
      const cents = parseAmount(limit);
      if (cents === null) {
        const r = rowOr404(req, res, month, categoryId) ?? present({
          categoryId, name: cat.name, color: cat.color, archived: cat.archived,
          spentCents: 0, limitCents: null, ratio: null, status: 'none',
        });
        if (res.headersSent) return;
        res.status(400);
        if (isHtmx(req)) {
          res.set({ 'HX-Retarget': `#budget-${categoryId}`, 'HX-Reswap': 'outerHTML' });
          res.render('partials/budget-row', { r, month, editing: true, error: LIMIT_ERROR, typed: limit });
        } else {
          res.render('budgets', {
            title: 'Budgets', tab: 'budgets', editId: categoryId, error: LIMIT_ERROR, typed: limit, ...viewLocals(month),
          });
        }
        return;
      }
      repo.setBudget(categoryId, month, cents);
    }

    if (isHtmx(req)) res.render('partials/budgets-view', { ...viewLocals(month), editId: 0, error: '' });
    else res.redirect(303, `/budgets?month=${month}`);
  });

  router.post('/budgets/copy', (req, res) => {
    const month = monthFrom((req.body as Record<string, unknown> | undefined)?.['month']);
    const n = repo.copyBudgetsFromPrevious(month);
    if (isHtmx(req)) res.render('partials/budgets-view', { ...viewLocals(month, copyNotice(n, month)), editId: 0, error: '' });
    else res.redirect(303, `/budgets?month=${month}&copied=${n}`);
  });

  return router;
}
