import { Router, type Response } from 'express';
import { z } from 'zod';
import { budgetStatus, type BudgetRow, type BudgetStatus } from '../db/repo.js';
import { centsToInput, parseAmount } from '../money.js';
import { isMonth, monthLabel, nextMonth, prevMonth, type Month } from '../months.js';
import { isHtmx, notFound, renderError, type RouteCtx } from './ctx.js';

const LIMIT_ERROR = 'Enter an amount like 400 (up to 100,000).';

const postSchema = z.object({
  categoryId: z.coerce.number().int().positive(),
  month: z.string().refine(isMonth),
  action: z.enum(['save', 'clear']).default('save'),
  limit: z.string().default(''),
  /** "Roll over what's left": a ticked checkbox sends 1, an unticked one nothing. */
  rollover: z.literal('1').optional(),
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
  /** "Limit $200 + $35 from last month", or '' when nothing carried over. */
  carryLine: string;
  /** "Applies from December 2026 on" when the limit was set in the shown month, else ''. */
  fromHint: string;
  /** Rollover is on for the shown month. */
  rolloverOn: boolean;
  /** "December 2026": the month a saved limit applies from. */
  monthTitle: string;
}

export function budgetsRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();
  const money = ctx.money;
  const monthFrom = ctx.monthOr;

  function present(r: BudgetRow, month: Month): RowVM {
    const pct = r.ratio === null ? 0 : Math.min(100, Math.round(r.ratio * 100));
    const left = (r.availableCents ?? 0) - r.spentCents;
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
      usedPct: r.ratio === null ? 0 : Math.round(r.ratio * 100),
      carryLine: r.limitCents !== null && r.carryCents > 0 ? `Limit ${money(r.limitCents)} + ${money(r.carryCents)} from last month` : '',
      fromHint: r.limitCents !== null && r.limitFrom === month ? `Applies from ${monthLabel(month)} on` : '',
      rolloverOn: r.rolloverFrom !== null && r.rolloverFrom <= month,
      monthTitle: monthLabel(month) };
  }

  function viewLocals(month: Month): Record<string, unknown> {
    const rows = repo.budgetProgress(month).map((r) => present(r, month));
    const limited = rows.filter((r) => r.availableCents !== null);
    // what's available: each limit plus anything rolled over into it
    const limit = limited.reduce((s, r) => s + (r.availableCents ?? 0), 0);
    const spent = limited.reduce((s, r) => s + r.spentCents, 0);
    const totalTone = budgetStatus(spent, limit === 0 ? null : limit);
    return {
      month,
      monthTitle: monthLabel(month),
      prev: prevMonth(month),
      next: nextMonth(month),
      rows,
      total: limit === 0 ? null : { limit, spent, pct: Math.min(100, Math.round((spent / limit) * 100)), tone: totalTone },
    };
  }

  const rowOr404 = (res: Response, month: Month, id: number): RowVM | undefined => {
    const row = repo.budgetProgress(month).find((r) => r.categoryId === id);
    if (!row) {
      notFound(res, 'category');
      return undefined;
    }
    return present(row, month);
  };

  router.get('/budgets', (req, res) => {
    const month = monthFrom(req.query['month']);
    const editId = Number(req.query['edit']);
    res.render('budgets', {
      title: 'Budgets',
      tab: 'budgets',
      editId: Number.isInteger(editId) ? editId : 0,
      error: '',
      ...viewLocals(month),
    });
  });

  // ---- htmx row fragments (plain browsers use /budgets?edit=ID instead) ----
  router.get('/budgets/:id/edit', (req, res) => {
    const month = monthFrom(req.query['month']);
    const id = Number(req.params['id']);
    if (!isHtmx(req)) return res.redirect(302, `/budgets?month=${month}&edit=${id}`);
    const r = rowOr404(res, month, id);
    if (r) res.render('partials/budget-row', { r, month, editing: true, error: '' });
  });

  router.get('/budgets/:id/row', (req, res) => {
    const month = monthFrom(req.query['month']);
    const id = Number(req.params['id']);
    if (!isHtmx(req)) return res.redirect(302, `/budgets?month=${month}`);
    const r = rowOr404(res, month, id);
    if (r) res.render('partials/budget-row', { r, month, editing: false, error: '' });
  });

  router.post('/budgets', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = postSchema.safeParse(body);
    if (!parsed.success) {
      renderError(res, 400, 'Something is off', "That didn't look right. Go back and try again.");
      return;
    }
    const { categoryId, month, action, limit, rollover } = parsed.data;
    const cat = repo.getCategory(categoryId);
    if (!cat || cat.kind !== 'expense') {
      renderError(res, 400, 'Something is off', 'Budgets are for spending categories only.');
      return;
    }

    if (action === 'clear') {
      repo.clearBudget(categoryId, month);
    } else {
      const cents = parseAmount(limit);
      if (cents === null) {
        const r = rowOr404(res, month, categoryId) ?? present({
          categoryId, name: cat.name, color: cat.color, archived: cat.archived, spentCents: 0, limitCents: null,
          limitFrom: null, carryCents: 0, availableCents: null, rolloverFrom: null, ratio: null, status: 'none',
        }, month);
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
      // the rollover box shows unticked in months before rollover starts, so an unticked box
      // only turns rollover off when it was on for the shown month
      const rolloverFrom = repo.budgetProgress(month).find((r) => r.categoryId === categoryId)?.rolloverFrom ?? null;
      repo.setBudget(categoryId, month, cents);
      if (rollover === '1') repo.setRollover(categoryId, month);
      else if (rolloverFrom !== null && rolloverFrom <= month) repo.setRollover(categoryId, null);
    }

    if (isHtmx(req)) res.render('partials/budgets-view', { ...viewLocals(month), editId: 0, error: '' });
    else res.redirect(303, `/budgets?month=${month}`);
  });

  return router;
}
