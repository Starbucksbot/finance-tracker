import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { isSaving, type Activity, type Goal, type HouseholdRepo, type MoneyAccount, type MoveError, type SavingsMove } from '../db/repo.js';
import { centsToInput, formatRate, parseAmount, parseBalance, rateToInput } from '../money.js';
import { REPEAT_OPTIONS, advance, scheduleFrom } from '../recurring.js';
import { dayLabel, isDate, isMonth, monthName, monthShort } from '../months.js';
import { createUndoSigner } from '../undo.js';
import { isHtmx, notFound, renderError, renderSheet, sheetDone, sheetFail, type RouteCtx } from './ctx.js';
import { celebrations } from './progress.js';
import { debtsLocals, ordinal } from './debts.js';
import { body, errorsFrom as fieldErrors, moneyField, rateField, str, type FieldErrors } from './form.js';

const MSG = {
  kind: 'Choose Savings or Investment.',
  name: 'Enter a name (up to 40 characters).',
  duplicate: 'You already have an account with that name.',
  balance: 'Enter an amount like 2500 or 2,500.00.',
  rate: 'Enter the yearly interest rate as a percent, like 4.25 (or leave it empty).',
  amount: 'Enter an amount like 50 or 50.00 (up to 100,000).',
  date: 'Pick a real date.',
  note: 'Keep the note under 200 characters.',
  target: 'Enter the amount you want to reach, like 5000.',
  accountId: 'Pick an account.',
  byMonth: 'Pick a month, or leave it empty.',
  goalName: 'Keep the name under 40 characters.',
  more_than_balance: "That's more than the account holds.",
  needed_later: 'Money taken out later needs this: the account would go below zero. Change or delete that first.',
  no_change: "That's already the balance.",
  before_last_fix: 'You already entered a value on a later date. Use that date or a later one.',
  repeat: 'Pick how often it repeats.',
} as const;

type Errors = FieldErrors;


const name = z.string().trim().min(1).max(40);
const note = z.string().trim().max(200);
// `currency`: the person's own (a lone "1,234" is refused in euros).
const newAccountSchema = (currency: string) =>
  z.object({ kind: z.enum(['savings', 'investment']), name, balance: moneyField((s) => parseBalance(s, currency)), rate: rateField });
const editAccountSchema = z.object({ name, rate: rateField });
const moveSchema = (currency: string) => z.object({ amount: moneyField((s) => parseAmount(s, currency)), date: z.string().refine(isDate), note });
/** Add money can repeat ('' = not sent = never). */
const addSchema = (currency: string) => moveSchema(currency).extend({ repeat: z.enum(['', 'never', 'monthly', 'weekly', 'biweekly']) });
const balanceSchema = (currency: string) => z.object({ balance: moneyField((s) => parseBalance(s, currency)), date: z.string().refine(isDate), note });
const goalSchema = (currency: string) => z.object({
  name: z.string().trim().max(40),
  accountId: z.coerce.number().int().positive(),
  target: moneyField((s) => parseBalance(s, currency)).refine((c) => c > 0),
  byMonth: z.string().refine((s) => s === '' || isMonth(s)),
});

/** Field name of the first zod issue on each field → its message. */
const errorsFrom = (issues: Array<{ path: PropertyKey[] }>, rename: Record<string, keyof typeof MSG> = {}): Errors =>
  fieldErrors(MSG, issues, rename);

/** How each kind of entry reads on an account's history, and which way it moved the balance. */
function activityLine(a: Activity, accountId: number, kind: MoneyAccount['kind']): { label: string; sign: 1 | -1 } {
  switch (a.kind) {
    case 'deposit': return { label: 'Added', sign: 1 };
    case 'withdrawal': return { label: 'Taken out', sign: -1 };
    case 'interest': return { label: 'Interest', sign: 1 };
    case 'adjust': return { label: kind === 'investment' ? 'Value update' : 'Balance fix', sign: a.amountCents < 0 ? -1 : 1 };
    case 'transfer':
      return a.toAccountId === accountId
        ? { label: `Moved in from ${a.accountName ?? 'another account'}`, sign: 1 }
        : { label: `Moved to ${a.toAccountName ?? 'another account'}`, sign: -1 };
    case 'payment': return { label: `Paid ${a.toAccountName ?? 'a debt'}`, sign: -1 };
    case 'income': return { label: a.categoryName ?? 'Income', sign: 1 };
    case 'refund': return { label: `Refund · ${a.categoryName ?? 'Spending'}`, sign: 1 };
    default: return { label: a.categoryName ?? 'Spending', sign: -1 };
  }
}

/** What the Savings tab (and its refreshed view after a sheet saves) shows. */
export function savingsLocals(ctx: RouteCtx, household: HouseholdRepo): Record<string, unknown> {
  const { repo } = ctx;
  const today = ctx.today();
  const o = repo.savingsOverview(today); // adds any interest due on the person's own accounts first
  const allGoals = repo.listGoals(today);
  const goals = allGoals.filter((g) => g.kind === 'save');
  return {
    ...o,
    goals,
    // Cards & loans (each with its payoff goal)
    ...debtsLocals(ctx, allGoals),
    ordinal,
    // everyone sees the list; only totals, names and the viewer's own account
    shared: household.list(ctx.userId(), today),
    year: today.slice(0, 4),
    thisMonth: today.slice(0, 7),
    monthName: monthName(today.slice(0, 7)),
    formatRate,
    /** '2027-12' → 'Dec 2027' */
    shortMonth: (m: string) => `${monthShort(m)} ${m.slice(0, 4)}`,
    // goal milestones (own and shared) reached since last time, celebrated once
    celebrate: celebrations(ctx),
  };
}

export function savingsRouter(ctx: RouteCtx, household: HouseholdRepo): Router {
  const { repo } = ctx;
  const router = Router();

  const viewLocals = (): Record<string, unknown> => savingsLocals(ctx, household);
  const undo = createUndoSigner(ctx.config.SESSION_SECRET, ctx.now);

  /**
   * After deleting (or undoing) a move: htmx closes the sheet, swaps in the refreshed Savings
   * view and shows a toast (with Undo after a delete); a plain browser goes back to /savings.
   */
  const doneWithToast = (req: Request, res: Response, toast: Record<string, unknown>): void => {
    if (!isHtmx(req)) return res.redirect(303, '/savings');
    res.set({ 'HX-Trigger': 'closeSheet', 'HX-Retarget': '#savings-view', 'HX-Reswap': 'outerHTML' });
    res.render('partials/savings-saved', { ...viewLocals(), toast });
  };

  // The view is built only when it's sent: building it marks milestones as celebrated.
  const done = (req: Request, res: Response): void => {
    if (!isHtmx(req)) return res.redirect(303, '/savings');
    sheetDone(req, res, { view: 'savings-view', locals: viewLocals(), url: '/savings' });
  };

  router.get('/savings', (_req, res) => {
    res.render('savings', { title: 'Money', tab: 'savings', ...viewLocals() });
  });

  // ---------- accounts ----------

  /** This person's savings or investment account from :id, or a 404. */
  const accountOr404 = (req: Request, res: Response): MoneyAccount | undefined => {
    const id = Number(req.params['id']);
    const a = Number.isInteger(id) ? repo.getAccount(id, ctx.today()) : undefined;
    if (!a || !isSaving(a.kind)) {
      notFound(res, 'account');
      return undefined;
    }
    return a;
  };

  const accountForm = (
    values: Record<string, string>,
    errors: Errors,
    account?: MoneyAccount,
  ): Record<string, unknown> => ({
    title: account ? 'Edit account' : 'Add an account',
    tab: 'savings',
    account,
    action: account ? `/savings/accounts/${account.id}` : '/savings/accounts',
    values,
    errors,
  });

  router.get('/savings/accounts/new', (req, res) => {
    const kind = req.query['kind'] === 'investment' ? 'investment' : 'savings';
    renderSheet(req, res, 'saving-account-form', accountForm({ kind, name: '', balance: '', rate: '' }, {}));
  });

  router.post('/savings/accounts', (req, res) => {
    const b = body(req);
    const values = { kind: str(b['kind']), name: str(b['name']), balance: str(b['balance']), rate: str(b['rate']) };
    // Investments have no rate: whatever the hidden field held is ignored.
    const p = newAccountSchema(ctx.prefs().currency).safeParse(values.kind === 'investment' ? { ...values, rate: '' } : values);
    if (!p.success) return sheetFail(req, res, 'saving-account-form', accountForm(values, errorsFrom(p.error.issues)));
    const r = repo.createAccount(
      { kind: p.data.kind, name: p.data.name, openingCents: p.data.balance, aprBp: p.data.rate },
      ctx.today(),
    );
    if (!r.ok) {
      const errors = r.error === 'duplicate' ? { name: MSG.duplicate } : { form: MSG.balance };
      return sheetFail(req, res, 'saving-account-form', accountForm(values, errors));
    }
    done(req, res);
  });

  router.get('/savings/accounts/:id', (req, res) => {
    const a = accountOr404(req, res);
    if (!a) return;
    const today = ctx.today();
    const o = repo.savingsOverview(today);
    const detail = [...o.accounts, ...o.hidden].find((x) => x.id === a.id);
    const history = repo.listAccountActivity(a.id).map((e) => ({
      ...e,
      ...activityLine(e, a.id, a.kind),
      when: dayLabel(e.date, today),
      future: e.date > today,
    }));
    renderSheet(req, res, 'saving-account', {
      title: a.name,
      tab: 'savings',
      a: detail ?? a,
      history,
      depositRules: repo.activeDepositRules(a.id),
      formatRate,
      yearlyCents: a.kind === 'savings' && a.aprBp > 0 && a.balanceCents > 0 ? Math.round((a.balanceCents * a.aprBp) / 10_000) : 0,
    });
  });

  router.get('/savings/accounts/:id/edit', (req, res) => {
    const a = accountOr404(req, res);
    if (!a) return;
    renderSheet(req, res, 'saving-account-form', accountForm({ kind: a.kind, name: a.name, balance: '', rate: rateToInput(a.aprBp) }, {}, a));
  });

  router.post('/savings/accounts/:id', (req, res) => {
    const a = accountOr404(req, res); // also adds any interest due at the old rate
    if (!a) return;
    const b = body(req);
    const values = { kind: a.kind, name: str(b['name']), balance: '', rate: a.kind === 'savings' ? str(b['rate']) : '' };
    const p = editAccountSchema.safeParse(values);
    if (!p.success) return sheetFail(req, res, 'saving-account-form', accountForm(values, errorsFrom(p.error.issues), a));
    const r = repo.updateAccount(a.id, { name: p.data.name, ...(a.kind === 'savings' ? { aprBp: p.data.rate } : {}) });
    if (!r.ok) {
      return sheetFail(req, res, 'saving-account-form', accountForm(values, r.error === 'duplicate' ? { name: MSG.duplicate } : { rate: MSG.rate }, a));
    }
    done(req, res);
  });

  router.post('/savings/accounts/:id/archive', (req, res) => {
    const a = accountOr404(req, res);
    if (!a) return;
    repo.setAccountArchived(a.id, true);
    done(req, res);
  });

  router.post('/savings/accounts/:id/restore', (req, res) => {
    const a = accountOr404(req, res);
    if (!a) return;
    repo.setAccountArchived(a.id, false);
    done(req, res);
  });

  /** Deleting asks first, and names the goals that go with the account. */
  router.get('/savings/accounts/:id/delete', (req, res) => {
    const a = accountOr404(req, res);
    if (!a) return;
    const goals = repo.listGoals(ctx.today()).filter((g) => g.accountId === a.id);
    renderSheet(req, res, 'saving-account-delete', { title: `Delete ${a.name}?`, tab: 'savings', a, goals });
  });

  router.post('/savings/accounts/:id/delete', (req, res) => {
    const a = accountOr404(req, res);
    if (!a) return;
    // Only one with nothing recorded on it; otherwise hide it (the button isn't shown then).
    if (repo.deleteAccount(a.id) === 'has_entries') repo.setAccountArchived(a.id, true);
    done(req, res);
  });

  // ---------- money in / out ----------

  type Dir = 'add' | 'take';
  const moveForm = (a: MoneyAccount, dir: Dir, values: Record<string, string>, errors: Errors, move?: SavingsMove): Record<string, unknown> => ({
    title: move ? (dir === 'add' ? 'Edit money added' : 'Edit money taken out') : dir === 'add' ? `Add to ${a.name}` : `Take out of ${a.name}`,
    tab: 'savings',
    a,
    dir,
    action: move ? `/savings/moves/${move.id}` : `/savings/accounts/${a.id}/${dir}`,
    values,
    errors,
    repeatOptions: REPEAT_OPTIONS,
    moveId: move?.id ?? null,
  });

  for (const dir of ['add', 'take'] as const) {
    router.get(`/savings/accounts/:id/${dir}`, (req, res) => {
      const a = accountOr404(req, res);
      if (!a || a.archived) return a && notFound(res, 'account');
      renderSheet(req, res, 'saving-move-form', moveForm(a, dir, { amount: '', date: ctx.today(), note: '', repeat: 'never' }, {}));
    });

    router.post(`/savings/accounts/:id/${dir}`, (req, res) => {
      const a = accountOr404(req, res);
      if (!a || a.archived) return a && notFound(res, 'account');
      const b = body(req);
      const values = { amount: str(b['amount']), date: str(b['date']), note: str(b['note']), repeat: dir === 'add' ? str(b['repeat']) : '' };
      const p = addSchema(ctx.prefs().currency).safeParse(values);
      if (!p.success) return sheetFail(req, res, 'saving-move-form', moveForm(a, dir, values, errorsFrom(p.error.issues)));
      const input = { accountId: a.id, amountCents: p.data.amount, date: p.data.date, note: p.data.note };
      const r = dir === 'add' ? repo.recordDeposit(input, ctx.today()) : repo.recordWithdrawal(input, ctx.today());
      if (!r.ok) return sheetFail(req, res, 'saving-move-form', moveForm(a, dir, values, moveErrors(r.error)));
      const cadence = p.data.repeat;
      if (dir === 'add' && cadence !== '' && cadence !== 'never') {
        // This deposit is the first one; the rule starts at the next date.
        const schedule = scheduleFrom(cadence, p.data.date);
        const rule = repo.createRecurring({
          kind: 'deposit', accountId: a.id, amountCents: p.data.amount, note: p.data.note, ...schedule, nextDate: advance(schedule, p.data.date),
        });
        if (!rule.ok) throw new Error(`repeating deposit not saved: ${rule.error}`); // the deposit's checks passed; can't happen
        repo.postRecurring(ctx.today()); // a back-dated start: the dates already due show up right away
      }
      done(req, res);
    });
  }

  // ---------- correct or delete money added / taken out ----------

  /** This person's deposit or withdrawal from :id, with its account, or a 404. */
  const moveOr404 = (req: Request, res: Response): { m: SavingsMove; a: MoneyAccount } | undefined => {
    const id = Number(req.params['id']);
    const m = Number.isInteger(id) ? repo.getMove(id) : undefined;
    const a = m ? repo.getAccount(m.accountId, ctx.today()) : undefined;
    if (!m || !a) {
      notFound(res, 'entry');
      return undefined;
    }
    return { m, a };
  };
  const dirOf = (m: SavingsMove): Dir => (m.kind === 'deposit' ? 'add' : 'take');

  // (before /savings/moves/:id, which would take 'undo' for an id)
  router.post('/savings/moves/undo', (req, res) => {
    const ticket = undo.verify(body(req)['token'], ctx.userId());
    if (!ticket || !repo.restoreMove(ticket.entry, ticket.nonce, ctx.today())) {
      if (isHtmx(req)) {
        res.status(400).set({ 'HX-Retarget': '#toast', 'HX-Reswap': 'innerHTML' })
          .render('partials/toast', { message: "Couldn't undo that." });
      } else {
        renderError(res, 400, "Couldn't undo", 'That undo has expired, was already used, or the account no longer has the money.');
      }
      return;
    }
    doneWithToast(req, res, { message: `Restored · ${ctx.money(ticket.entry.amountCents)}` });
  });

  router.get('/savings/moves/:id/edit', (req, res) => {
    const found = moveOr404(req, res);
    if (!found) return;
    const { m, a } = found;
    renderSheet(req, res, 'saving-move-form', moveForm(a, dirOf(m), { amount: centsToInput(m.amountCents), date: m.date, note: m.note, repeat: '' }, {}, m));
  });

  router.post('/savings/moves/:id', (req, res) => {
    const found = moveOr404(req, res);
    if (!found) return;
    const { m, a } = found;
    const b = body(req);
    const values = { amount: str(b['amount']), date: str(b['date']), note: str(b['note']), repeat: '' };
    const p = moveSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'saving-move-form', moveForm(a, dirOf(m), values, errorsFrom(p.error.issues), m));
    const r = repo.updateMove(m.id, { amountCents: p.data.amount, date: p.data.date, note: p.data.note }, ctx.today());
    if (!r.ok) {
      const errors = r.error === 'more_than_balance'
        ? { amount: m.kind === 'deposit' ? MSG.needed_later : MSG.more_than_balance }
        : moveErrors(r.error);
      return sheetFail(req, res, 'saving-move-form', moveForm(a, dirOf(m), values, errors, m));
    }
    done(req, res);
  });

  /** Without JavaScript a delete asks first (there's no Undo toast to catch a slip). */
  router.get('/savings/moves/:id/delete', (req, res) => {
    const found = moveOr404(req, res);
    if (!found) return;
    renderSheet(req, res, 'saving-move-delete', { title: 'Delete this?', tab: 'savings', m: found.m, a: found.a });
  });

  /** Deletes straight away; htmx gets a toast with Undo. Refused when later withdrawals need the money. */
  router.post('/savings/moves/:id/delete', (req, res) => {
    const found = moveOr404(req, res);
    if (!found) return;
    const { m, a } = found;
    const r = repo.deleteMoveForUndo(m.id, ctx.today());
    if (!r.ok) {
      const values = { amount: centsToInput(m.amountCents), date: m.date, note: m.note, repeat: '' };
      return sheetFail(req, res, 'saving-move-form', moveForm(a, dirOf(m), values, { form: MSG.needed_later }, m));
    }
    doneWithToast(req, res, { message: 'Deleted', undoToken: undo.sign(ctx.userId(), r.entry), undoAction: '/savings/moves/undo' });
  });

  const moveErrors = (e: MoveError): Errors =>
    e === 'more_than_balance' ? { amount: MSG.more_than_balance }
      : e === 'no_change' ? { balance: MSG.no_change }
        : e === 'invalid' ? { amount: MSG.amount }
          : { form: "That account can't be used for this." };

  // ---------- update value / fix balance ----------

  const balanceForm = (a: MoneyAccount, values: Record<string, string>, errors: Errors): Record<string, unknown> => ({
    title: a.kind === 'investment' ? `Update ${a.name}` : `Fix ${a.name}`,
    tab: 'savings',
    a,
    action: `/savings/accounts/${a.id}/balance`,
    values,
    errors,
  });

  router.get('/savings/accounts/:id/balance', (req, res) => {
    const a = accountOr404(req, res);
    if (!a || a.archived) return a && notFound(res, 'account');
    renderSheet(req, res, 'saving-balance-form', balanceForm(a, { balance: centsToInput(Math.max(0, a.balanceCents)), date: ctx.today(), note: '' }, {}));
  });

  router.post('/savings/accounts/:id/balance', (req, res) => {
    const a = accountOr404(req, res);
    if (!a || a.archived) return a && notFound(res, 'account');
    const b = body(req);
    const values = { balance: str(b['balance']), date: str(b['date']), note: str(b['note']) };
    const p = balanceSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'saving-balance-form', balanceForm(a, values, errorsFrom(p.error.issues)));
    const r = repo.setBalance({ accountId: a.id, balanceCents: p.data.balance, date: p.data.date, note: p.data.note }, ctx.today());
    if (!r.ok) {
      const errors = r.error === 'no_change' ? { balance: MSG.no_change }
        : r.error === 'before_last_fix' ? { date: MSG.before_last_fix }
          : { balance: MSG.balance };
      return sheetFail(req, res, 'saving-balance-form', balanceForm(a, values, errors));
    }
    done(req, res);
  });

  // ---------- goals ----------

  const goalForm = (values: Record<string, string>, errors: Errors, goal?: Goal): Record<string, unknown> => ({
    title: goal ? 'Edit goal' : 'Add a goal',
    tab: 'savings',
    goal,
    action: goal ? `/savings/goals/${goal.id}` : '/savings/goals',
    accounts: repo.savingsOverview(ctx.today()).accounts,
    values,
    errors,
    thisMonth: ctx.thisMonth(),
  });

  const goalOr404 = (req: Request, res: Response): Goal | undefined => {
    const id = Number(req.params['id']);
    const g = Number.isInteger(id) ? repo.listGoals(ctx.today()).find((x) => x.id === id && x.kind === 'save') : undefined;
    if (!g) notFound(res, 'goal');
    return g;
  };

  router.get('/savings/goals/new', (req, res) => {
    const first = repo.savingsOverview(ctx.today()).accounts[0];
    renderSheet(req, res, 'goal-form', goalForm({ name: '', accountId: first ? String(first.id) : '', target: '', byMonth: '' }, {}));
  });

  router.post('/savings/goals', (req, res) => {
    const b = body(req);
    const values = { name: str(b['name']), accountId: str(b['accountId']), target: str(b['target']), byMonth: str(b['byMonth']) };
    const p = goalSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'goal-form', goalForm(values, errorsFrom(p.error.issues, { name: 'goalName' })));
    const acct = repo.getAccount(p.data.accountId, ctx.today());
    if (!acct || !isSaving(acct.kind) || acct.archived) return sheetFail(req, res, 'goal-form', goalForm(values, { accountId: MSG.accountId }));
    const r = repo.createGoal(
      { kind: 'save', accountId: acct.id, name: p.data.name, targetCents: p.data.target, byMonth: p.data.byMonth || null },
      ctx.today(),
    );
    if (!r.ok) return sheetFail(req, res, 'goal-form', goalForm(values, { target: MSG.target }));
    done(req, res);
  });

  router.get('/savings/goals/:id/edit', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    renderSheet(req, res, 'goal-form', goalForm(
      { name: g.name, accountId: String(g.accountId), target: centsToInput(g.targetCents ?? 0), byMonth: g.byMonth ?? '' }, {}, g,
    ));
  });

  router.post('/savings/goals/:id', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    const b = body(req);
    // The account can't change on an existing goal (its progress is measured from when it was set).
    const values = { name: str(b['name']), accountId: String(g.accountId), target: str(b['target']), byMonth: str(b['byMonth']) };
    const p = goalSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'goal-form', goalForm(values, errorsFrom(p.error.issues, { name: 'goalName' }), g));
    const r = repo.updateGoal(g.id, { name: p.data.name, targetCents: p.data.target, byMonth: p.data.byMonth || null });
    if (!r.ok) return sheetFail(req, res, 'goal-form', goalForm(values, { target: MSG.target }, g));
    done(req, res);
  });

  /** Deleting a goal asks first (there's no undo). */
  router.get('/savings/goals/:id/delete', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    renderSheet(req, res, 'confirm-delete', {
      title: `Delete ${g.name ? `“${g.name}”` : 'this goal'}?`,
      tab: 'savings',
      note: `Only the goal goes: ${g.accountName} and the money in it stay as they are. Its goal badges go too.`,
      action: `/savings/goals/${g.id}/delete`,
      target: '#savings-view',
      button: 'Delete goal',
      keepHref: `/savings/goals/${g.id}/edit`,
    });
  });

  router.post('/savings/goals/:id/delete', (req, res) => {
    const g = goalOr404(req, res);
    if (!g) return;
    repo.deleteGoal(g.id);
    done(req, res);
  });

  return router;
}
