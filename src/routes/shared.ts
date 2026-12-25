import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { HouseholdRepo, SharedGoal } from '../db/repo.js';
import { centsToInput, parseBalance } from '../money.js';
import { isMonth, monthShort } from '../months.js';
import { isHtmx, notFound, renderError, renderSheet, sheetDone, sheetFail, type RouteCtx } from './ctx.js';
import { savingsLocals } from './savings.js';
import { body, errorsFrom as fieldErrors, str, type FieldErrors } from './form.js';

/**
 * Shared household goals, in the Savings tab under "Shared goals". Opt-in: everyone sees the
 * list and each goal's total; joining links one of your own savings or investment accounts.
 * Nobody sees another member's account, balance or entries. Only the person who started a goal
 * can rename or remove it.
 */

const MSG = {
  name: 'Enter a name (up to 60 characters).',
  duplicate: 'There is already a shared goal with that name.',
  target: 'Enter the amount you want to reach together, like 10000.',
  byMonth: 'Pick a month, or leave it empty.',
  accountId: 'Pick one of your savings or investment accounts.',
  currency: 'The people in this goal use another currency. Amounts are never converted, so you can join only with the same currency (More → Settings).',
} as const;

type Errors = FieldErrors;

const target = (currency: string) => z.string().transform((s, c) => {
  const v = parseBalance(s, currency);
  if (v === null || v <= 0) {
    c.addIssue({ code: 'custom', message: 'bad amount' });
    return z.NEVER;
  }
  return v;
});
const goalSchema = (currency: string) => z.object({
  name: z.string().trim().min(1).max(60),
  target: target(currency),
  byMonth: z.string().refine((s) => s === '' || isMonth(s)),
});
/** '' = don't join yet (create form only). */
const accountField = z.string().regex(/^(|[1-9]\d{0,9})$/);
const joinSchema = z.object({ accountId: z.string().regex(/^[1-9]\d{0,9}$/) });

const errorsFrom = (issues: Array<{ path: PropertyKey[] }>): Errors => fieldErrors(MSG, issues);

export function sharedGoalsRouter(ctx: RouteCtx, household: HouseholdRepo): Router {
  const { repo } = ctx;
  const router = Router();

  // The view is built only when it's sent: building it marks milestones as celebrated.
  const done = (req: Request, res: Response): void => {
    if (!isHtmx(req)) return res.redirect(303, '/savings');
    sheetDone(req, res, { view: 'savings-view', locals: savingsLocals(ctx, household), url: '/savings' });
  };

  /** The person's own open savings/investment accounts (the picker). */
  const myAccounts = () => repo.savingsOverview(ctx.today()).accounts;

  const shortMonth = (m: string): string => `${monthShort(m)} ${m.slice(0, 4)}`;

  const goalOr404 = (req: Request, res: Response): SharedGoal | undefined => {
    const id = Number(req.params['id']);
    const g = Number.isInteger(id) && id > 0 ? household.get(ctx.userId(), id, ctx.today()) : undefined;
    if (!g) notFound(res, 'shared goal');
    return g;
  };

  /** Only the person who started it may change it. */
  const creatorOr403 = (req: Request, res: Response): SharedGoal | undefined => {
    const g = goalOr404(req, res);
    if (!g) return undefined;
    if (!g.isCreator) {
      renderError(res, 403, 'Not yours to change', 'Only the person who started this shared goal can rename or remove it.');
      return undefined;
    }
    return g;
  };

  const goalForm = (values: Record<string, string>, errors: Errors, goal?: SharedGoal): Record<string, unknown> => ({
    title: goal ? 'Edit shared goal' : 'Start a shared goal',
    tab: 'savings',
    goal,
    action: goal ? `/savings/shared/${goal.id}` : '/savings/shared',
    accounts: goal ? [] : myAccounts(),
    values,
    errors,
    thisMonth: ctx.thisMonth(),
  });

  const joinForm = (g: SharedGoal, values: Record<string, string>, errors: Errors): Record<string, unknown> => ({
    title: g.mine ? `Change your account · ${g.name}` : `Join ${g.name}`,
    tab: 'savings',
    g,
    accounts: myAccounts(),
    values,
    errors,
  });

  router.get('/savings/shared/new', (req, res) => {
    renderSheet(req, res, 'shared-goal-form', goalForm({ name: '', target: '', byMonth: '', accountId: '' }, {}));
  });

  router.post('/savings/shared', (req, res) => {
    const b = body(req);
    const values = { name: str(b['name']), target: str(b['target']), byMonth: str(b['byMonth']), accountId: str(b['accountId']) };
    const p = goalSchema(ctx.prefs().currency).extend({ accountId: accountField }).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'shared-goal-form', goalForm(values, errorsFrom(p.error.issues)));
    const r = household.create(
      ctx.userId(),
      { name: p.data.name, targetCents: p.data.target, byMonth: p.data.byMonth || null },
      p.data.accountId === '' ? null : Number(p.data.accountId),
    );
    if (!r.ok) {
      const errors = r.error === 'duplicate' ? { name: MSG.duplicate } : r.error === 'bad_account' ? { accountId: MSG.accountId } : { target: MSG.target };
      return sheetFail(req, res, 'shared-goal-form', goalForm(values, errors));
    }
    done(req, res);
  });

  router.get('/savings/shared/:id', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    renderSheet(req, res, 'shared-goal', { title: g.name, tab: 'savings', g, shortMonth, canJoin: myAccounts().length > 0 });
  });

  router.get('/savings/shared/:id/join', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    const first = myAccounts()[0];
    const accountId = g.mine ? String(g.mine.accountId) : first ? String(first.id) : '';
    renderSheet(req, res, 'shared-join', joinForm(g, { accountId }, {}));
  });

  router.post('/savings/shared/:id/join', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    const values = { accountId: str(body(req)['accountId']) };
    const p = joinSchema.safeParse(values);
    if (!p.success) return sheetFail(req, res, 'shared-join', joinForm(g, values, { accountId: MSG.accountId }));
    // The account must be the person's own open savings/investment account (checked in SQL).
    const r = household.join(ctx.userId(), g.id, Number(p.data.accountId));
    if (r === 'not_found') return notFound(res, 'shared goal');
    if (r === 'bad_account') return sheetFail(req, res, 'shared-join', joinForm(g, values, { accountId: MSG.accountId }));
    if (r === 'other_currency') return sheetFail(req, res, 'shared-join', joinForm(g, values, { accountId: MSG.currency }));
    done(req, res);
  });

  router.post('/savings/shared/:id/leave', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    household.leave(ctx.userId(), g.id);
    done(req, res);
  });

  router.get('/savings/shared/:id/edit', (req, res) => {
    const g = creatorOr403(req, res);
    if (!g) return;
    renderSheet(req, res, 'shared-goal-form', goalForm(
      { name: g.name, target: centsToInput(g.targetCents), byMonth: g.byMonth ?? '', accountId: '' }, {}, g,
    ));
  });

  router.post('/savings/shared/:id', (req, res) => {
    const g = creatorOr403(req, res);
    if (!g) return;
    const b = body(req);
    const values = { name: str(b['name']), target: str(b['target']), byMonth: str(b['byMonth']), accountId: '' };
    const p = goalSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'shared-goal-form', goalForm(values, errorsFrom(p.error.issues), g));
    const r = household.update(ctx.userId(), g.id, { name: p.data.name, targetCents: p.data.target, byMonth: p.data.byMonth || null });
    if (r === 'not_found') return notFound(res, 'shared goal');
    if (r === 'forbidden') return renderError(res, 403, 'Not yours to change', 'Only the person who started this shared goal can rename or remove it.');
    if (r !== 'ok') return sheetFail(req, res, 'shared-goal-form', goalForm(values, r === 'duplicate' ? { name: MSG.duplicate } : { target: MSG.target }, g));
    done(req, res);
  });

  /** Removing a shared goal asks first: it goes for everyone in it, and there's no undo. */
  router.get('/savings/shared/:id/archive', (req, res) => {
    const g = creatorOr403(req, res);
    if (!g) return;
    const who = g.members.length > 0 ? ` (${g.members.join(', ')})` : '';
    renderSheet(req, res, 'confirm-delete', {
      title: `Remove “${g.name}” for everyone?`,
      tab: 'savings',
      note: `It disappears for everyone in it${who}. Nobody's accounts or money change.`,
      action: `/savings/shared/${g.id}/archive`,
      target: '#savings-view',
      button: 'Remove for everyone',
      keepHref: `/savings/shared/${g.id}/edit`,
    });
  });

  router.post('/savings/shared/:id/archive', (req, res) => {
    const g = creatorOr403(req, res);
    if (!g) return;
    household.archive(ctx.userId(), g.id);
    done(req, res);
  });

  return router;
}
