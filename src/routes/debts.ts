// Cards & loans on the Money tab (/savings): add, edit, hide or delete one; record a payment,
// enter a card's statement interest, set a payoff goal, delete a payment or interest entered by
// mistake. Loans get their interest on the 1st of each month by themselves (repo.accrueInterest).
// Card spending is entered on the entry form ("Paid with"); it is spending and raises the card.

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { isCash, isDebt, type AccountKind, type Activity, type DebtAccount, type DebtEntry, type Goal, type MoneyAccount, type MoveError } from '../db/repo.js';
import { centsToInput, formatRate, MAX_CENTS, parseAmount, parseBalance, rateToInput } from '../money.js';
import { dayLabel, isDate, isMonth, monthShort, type Month } from '../months.js';
import { COLOR_RE, PALETTE, paletteClass } from '../palette.js';
import { dueState } from '../plan.js';
import { isHtmx, notFound, renderSheet, sheetDone, sheetFail, type RouteCtx } from './ctx.js';
import { body, errorsFrom as fieldErrors, moneyField, optionalMoneyField, rateField, str, type FieldErrors } from './form.js';
import { sendHomeSaved } from './overview.js';

const MSG = {
  kind: 'Choose Card or Loan.',
  name: 'Enter a name (up to 40 characters).',
  duplicate: 'You already have an account with that name.',
  owed: 'Enter what you owe now, like 2500 or 2,500.00 (0 if nothing).',
  rate: 'Enter the yearly interest rate as a percent, like 24.99 (or leave it empty).',
  minimum: 'Enter an amount like 35 or 35.00, or leave it empty.',
  plan: 'Enter an amount like 200 or 200.00, or leave it empty.',
  dueDay: 'Pick a day from 1 to 28, or leave it empty.',
  color: 'Pick a colour.',
  amount: 'Enter an amount like 50 or 50.00 (up to 100,000).',
  date: 'Pick a real date.',
  note: 'Keep the note under 200 characters.',
  from: 'Pick where the money came from.',
  more_than_owed: "That's more than you owe on it.",
  more_than_balance: "That's more than that account holds.",
  duplicate_interest: 'Interest for that month is already entered. To change it, open the card, tap that interest in its history and delete it, then enter it again.',
  byMonth: 'Pick a month, or leave it empty.',
  goalName: 'Keep the name under 40 characters.',
} as const;

type Errors = FieldErrors;


const dueDayField = z.string().transform((s, ctx) => {
  if (s.trim() === '') return null;
  if (!/^\d{1,2}$/.test(s.trim()) || Number(s) < 1 || Number(s) > 28) {
    ctx.addIssue({ code: 'custom', message: 'bad day' });
    return z.NEVER;
  }
  return Number(s);
});

// `currency`: the person's own (a lone "1,234" is refused in euros).
const debtSchema = (currency: string) => z.object({
  kind: z.enum(['card', 'loan']),
  name: z.string().trim().min(1).max(40),
  owed: moneyField((s) => parseBalance(s, currency)),
  rate: rateField,
  minimum: optionalMoneyField((s) => parseAmount(s, currency)),
  plan: optionalMoneyField((s) => parseAmount(s, currency)),
  dueDay: dueDayField,
  color: z.string().regex(COLOR_RE).refine((c) => PALETTE.some((p) => p.toLowerCase() === c.toLowerCase())),
});
const paySchema = (currency: string) => z.object({
  amount: moneyField((s) => parseAmount(s, currency)),
  date: z.string().refine(isDate),
  from: z.string().regex(/^(|\d{1,15})$/),
  note: z.string().trim().max(200),
});
const interestSchema = (currency: string) => z.object({ amount: moneyField((s) => parseAmount(s, currency)), date: z.string().refine(isDate), note: z.string().trim().max(200) });
const goalSchema = z.object({ name: z.string().trim().max(40), byMonth: z.string().refine((s) => s === '' || isMonth(s)) });

const errorsFrom = (issues: Array<{ path: PropertyKey[] }>, rename: Record<string, keyof typeof MSG> = {}): Errors =>
  fieldErrors(MSG, issues, rename);

/** 1 → '1st', 22 → '22nd'. */
export const ordinal = (n: number): string => {
  const t = n % 100;
  const s = t >= 11 && t <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
  return `${n}${s}`;
};

const shortMonth = (m: Month): string => `${monthShort(m)} ${m.slice(0, 4)}`;

/** Days from now within which a due date reads "Due in N days" (further out: "Due on the 15th"). */
const SOON_DAYS = 10;

/**
 * Where the next payment stands, for the card and loan rows: 'Paid this month', 'Next payment
 * made' (next month's, paid early), 'Due today', 'Due tomorrow', 'Due in 4 days', 'Due on the 15th',
 * 'Due date passed' (nothing paid since the due date before it), or '' (nothing owed, or no due
 * day). Once this month's due date is met it counts towards next month's, across the month's end
 * (due on the 1st, on Dec 31: 'Due tomorrow'). Same rule as the reminders (dueState in plan.ts).
 * A due day past the month's end falls on its last day (31 → Feb 28). `today` is the person's own
 * day ('YYYY-MM-DD'); `paymentDates` its payments from the start of last month on.
 */
export function dueStatus(
  today: string,
  a: { dueDay: number | null; owedCents: number; paidThisMonthCents: number; paymentDates: string[]; addedOn?: string },
): { text: string; tone: 'ok' | 'warn' | '' } {
  if (a.owedCents <= 0) return { text: '', tone: '' };
  if (!a.dueDay) return a.paidThisMonthCents > 0 ? { text: 'Paid this month', tone: 'ok' } : { text: '', tone: '' };
  const st = dueState(today, a.dueDay, a.paymentDates, a.addedOn);
  if (st.passed) return { text: 'Due date passed', tone: 'warn' };
  if (st.paid) return { text: st.due.slice(0, 7) === today.slice(0, 7) ? 'Paid this month' : 'Next payment made', tone: 'ok' };
  const days = Math.round((Date.parse(`${st.due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (days === 0) return { text: 'Due today', tone: 'warn' };
  if (days === 1) return { text: 'Due tomorrow', tone: 'warn' };
  if (days <= SOON_DAYS) return { text: `Due in ${days} days`, tone: '' };
  return { text: `Due on the ${ordinal(Number(st.due.slice(8, 10)))}`, tone: '' };
}

/**
 * The amount buttons above a payment's amount: minimum, planned and the full amount owed, each
 * only when it applies, none above what's owed (or the most one payment can be), and one button
 * per amount (the fuller name wins: Full, then Planned, then Minimum). Shown in that order.
 */
export function payChoices(
  owedCents: number,
  minCents: number | null,
  planCents: number | null,
): Array<{ label: 'Minimum' | 'Planned' | 'Full'; cents: number; input: string }> {
  if (owedCents <= 0) return [];
  const cap = (c: number | null): number | null => (c !== null && c > 0 ? Math.min(c, owedCents, MAX_CENTS) : null);
  const wanted: Array<['Minimum' | 'Planned' | 'Full', number | null]> = [
    ['Full', owedCents <= MAX_CENTS ? owedCents : null],
    ['Planned', cap(planCents)],
    ['Minimum', cap(minCents)],
  ];
  const seen = new Set<number>();
  const out: Array<{ label: 'Minimum' | 'Planned' | 'Full'; cents: number; input: string }> = [];
  for (const [label, cents] of wanted) {
    if (cents === null || seen.has(cents)) continue;
    seen.add(cents);
    out.unshift({ label, cents, input: centsToInput(cents) });
  }
  return out;
}

/** A card or loan as the Money tab and its sheet show it: plain sentences, worked out here. */
export interface DebtView extends DebtAccount {
  owedCents: number;
  colorClass: string;
  /** '24.99% APR' or 'No interest rate set'. */
  rateText: string;
  /** 'Due on the 15th', or '' when no due day is set. */
  dueText: string;
  /** The next payment on the rows: 'Paid this month', 'Due in 3 days'… or '' (see dueStatus). */
  statusText: string;
  /** 'ok' (paid), 'warn' (due today/tomorrow or passed) or ''. */
  statusTone: 'ok' | 'warn' | '';
  /** When it's paid off at the planned (else minimum) payment, in words. */
  payoffText: string;
  /** Paid off since added, 0–100, or null (nothing was owed when it was added). */
  paidPct: number | null;
  goal: Goal | null;
}

export function debtView(ctx: RouteCtx, a: DebtAccount, goal: Goal | null): DebtView {
  const owed = Math.max(0, a.balanceCents);
  const plan = a.plan;
  let payoffText: string;
  if (owed === 0) payoffText = a.balanceCents < 0 ? `Paid off, with ${ctx.money(-a.balanceCents)} in credit.` : 'Paid off.';
  else if (!plan || plan.paymentCents === null) payoffText = "Add a monthly payment to see when it's paid off.";
  else if (plan.months === null) payoffText = `At ${ctx.money(plan.paymentCents)} a month the interest keeps up: it never gets paid off. Pay more each month.`;
  else if (plan.months === 1) payoffText = `Paid off with your next payment of ${ctx.money(Math.min(owed, plan.paymentCents))}.`;
  else payoffText = `Paid off in ${plan.months} months (${shortMonth(plan.doneBy ?? '')}) at ${ctx.money(plan.paymentCents)} a month.`;
  const status = dueStatus(ctx.today(), { dueDay: a.dueDay, owedCents: owed, paidThisMonthCents: a.paidThisMonthCents, paymentDates: a.paymentDates, addedOn: a.addedOn });
  return {
    ...a,
    owedCents: owed,
    colorClass: paletteClass(a.color),
    rateText: a.aprBp > 0 ? `${formatRate(a.aprBp)} APR` : 'No interest rate set',
    dueText: a.dueDay ? `Due on the ${ordinal(a.dueDay)}` : '',
    statusText: status.text,
    statusTone: status.tone,
    payoffText,
    paidPct: a.paidOffPct === null ? null : Math.round(a.paidOffPct * 100),
    goal,
  };
}

/** Cards and loans for the Money tab, each with its payoff goal (if any). */
export function debtsLocals(ctx: RouteCtx, goals: Goal[]): { debts: DebtView[]; hiddenDebts: DebtView[]; owedCents: number } {
  const o = ctx.repo.debtsOverview(ctx.today());
  const goalOf = (id: number): Goal | null => goals.find((g) => g.kind === 'payoff' && g.accountId === id) ?? null;
  return {
    debts: o.accounts.map((a) => debtView(ctx, a, goalOf(a.id))),
    hiddenDebts: o.hidden.map((a) => debtView(ctx, a, goalOf(a.id))),
    owedCents: o.owedCents,
  };
}

/** How an entry reads on a card's or loan's history, and which way it moved what's owed. */
/** `kind`: the card's or loan's own kind (a card's statement interest was typed in, so it can be deleted). */
function historyLine(e: Activity, kind: AccountKind): { label: string; sign: 1 | -1; editable: 'debt' | 'entry' | null } {
  switch (e.kind) {
    case 'payment': return { label: e.accountName ? `Payment from ${e.accountName}` : 'Payment', sign: -1, editable: 'debt' };
    case 'interest': return kind === 'card' ? { label: 'Statement interest', sign: 1, editable: 'debt' } : { label: 'Interest', sign: 1, editable: null };
    case 'adjust': return { label: 'Balance fix', sign: e.amountCents < 0 ? -1 : 1, editable: null };
    case 'refund': return { label: `Refund · ${e.categoryName ?? 'Spending'}`, sign: -1, editable: 'entry' };
    case 'expense': return { label: e.categoryName ?? 'Spending', sign: 1, editable: 'entry' };
    default: return { label: e.categoryName ?? e.kind, sign: 1, editable: null };
  }
}

export function debtsRouter(ctx: RouteCtx, viewLocals: () => Record<string, unknown>): Router {
  const { repo } = ctx;
  const router = Router();

  /**
   * A card's sheet opened from Home (?from=home, on its links and form actions) has no Money view
   * under it to swap: its saves close the sheet and send Home's view back with the toast, in the
   * same response (sendHomeSaved); a plain browser goes back to Home.
   */
  const fromHome = (req: Request): boolean => req.query['from'] === 'home';
  router.use(['/savings/debts', '/savings/debt-entries'], (req, res, next) => {
    res.locals['fromHome'] = fromHome(req);
    next();
  });

  /**
   * After a save: the sheet closes and a toast (in the app only, never a push) says what
   * happened, over the Money view or Home, whichever the sheet was opened from.
   */
  const done = (req: Request, res: Response, message: string): void => {
    const toast = { message };
    if (!fromHome(req)) return sheetDone(req, res, { view: 'savings-saved', locals: { ...viewLocals(), toast }, url: '/savings' });
    if (!isHtmx(req)) return res.redirect(303, '/');
    sendHomeSaved(ctx, res, ctx.thisMonth(), toast);
  };
  /** What's owed on it now, for the toast after a payment. */
  const owedNow = (id: number): number => Math.max(0, repo.getAccount(id, ctx.today())?.balanceCents ?? 0);

  /** This person's card or loan from :id (any, or only an open one), or a 404. */
  const debtOr404 = (req: Request, res: Response, open = false): MoneyAccount | undefined => {
    const id = Number(req.params['id']);
    const a = /^\d{1,15}$/.test(str(req.params['id'])) ? repo.getAccount(id, ctx.today()) : undefined;
    if (!a || !isDebt(a.kind) || (open && a.archived)) {
      notFound(res, 'card or loan');
      return undefined;
    }
    return a;
  };
  const goalOf = (id: number): Goal | null =>
    repo.listGoals(ctx.today()).find((g) => g.kind === 'payoff' && g.accountId === id) ?? null;
  const viewOf = (a: MoneyAccount): DebtView => {
    const o = repo.debtsOverview(ctx.today());
    const d = [...o.accounts, ...o.hidden].find((x) => x.id === a.id);
    return debtView(ctx, d ?? { ...a, interestThisYearCents: 0, paidThisMonthCents: 0, paymentDates: [], paidOffPct: null }, goalOf(a.id));
  };

  // ---------- add / edit ----------

  const form = (values: Record<string, string>, errors: Errors, account?: MoneyAccount): Record<string, unknown> => ({
    title: account ? `Edit ${account.name}` : 'Add a card or loan',
    tab: 'savings',
    account,
    action: account ? `/savings/debts/${account.id}` : '/savings/debts',
    values,
    errors,
    palette: PALETTE,
    ordinalOf: ordinal,
  });

  router.get('/savings/debts/new', (req, res) => {
    const kind = req.query['kind'] === 'loan' ? 'loan' : 'card';
    renderSheet(req, res, 'debt-form', form({
      kind, name: '', owed: '', rate: '', minimum: '', plan: '', dueDay: '', color: kind === 'loan' ? (PALETTE[2] as string) : (PALETTE[4] as string),
    }, {}));
  });

  const readForm = (b: Record<string, unknown>, kind: string): Record<string, string> => ({
    kind,
    name: str(b['name']),
    owed: str(b['owed']),
    rate: str(b['rate']),
    minimum: str(b['minimum']),
    plan: str(b['plan']),
    dueDay: str(b['dueDay']),
    color: str(b['color']),
  });

  router.post('/savings/debts', (req, res) => {
    const values = readForm(body(req), str(body(req)['kind']));
    const p = debtSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'debt-form', form(values, errorsFrom(p.error.issues)));
    const d = p.data;
    const r = repo.createAccount({
      kind: d.kind, name: d.name, openingCents: d.owed, aprBp: d.rate, minCents: d.minimum, planCents: d.plan, dueDay: d.dueDay, color: d.color,
    }, ctx.today());
    if (!r.ok) return sheetFail(req, res, 'debt-form', form(values, r.error === 'duplicate' ? { name: MSG.duplicate } : { form: MSG.owed }));
    done(req, res, `Added · ${d.name}`);
  });

  router.get('/savings/debts/:id/edit', (req, res) => {
    const a = debtOr404(req, res, true);
    if (!a) return;
    renderSheet(req, res, 'debt-form', form({
      kind: a.kind,
      name: a.name,
      owed: centsToInput(Math.max(0, a.balanceCents)),
      rate: rateToInput(a.aprBp),
      minimum: a.minCents === null ? '' : centsToInput(a.minCents),
      plan: a.planCents === null ? '' : centsToInput(a.planCents),
      dueDay: a.dueDay === null ? '' : String(a.dueDay),
      color: a.color,
    }, {}, a));
  });

  /**
   * Saves the details. A changed "Owed now" is recorded as a balance fix dated today (not a
   * rewrite of what was owed when it was added), so its history and payoff progress stay true.
   */
  router.post('/savings/debts/:id', (req, res) => {
    const a = debtOr404(req, res, true); // also adds any loan interest due at the old rate
    if (!a) return;
    const values = readForm(body(req), a.kind);
    const p = debtSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'debt-form', form(values, errorsFrom(p.error.issues), a));
    const d = p.data;
    const r = repo.updateAccount(a.id, { name: d.name, aprBp: d.rate, minCents: d.minimum, planCents: d.plan, dueDay: d.dueDay, color: d.color });
    if (!r.ok) return sheetFail(req, res, 'debt-form', form(values, r.error === 'duplicate' ? { name: MSG.duplicate } : { form: 'Check the amounts.' }, a));
    if (d.owed !== Math.max(0, a.balanceCents)) {
      const fix = repo.setBalance({ accountId: a.id, balanceCents: d.owed, date: ctx.today(), note: '' }, ctx.today());
      if (!fix.ok && fix.error !== 'no_change') return sheetFail(req, res, 'debt-form', form(values, { owed: MSG.owed }, a));
    }
    done(req, res, `Saved · ${d.name}`);
  });

  router.post('/savings/debts/:id/archive', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    repo.setAccountArchived(a.id, true);
    done(req, res, `Hidden · ${a.name}`);
  });

  router.post('/savings/debts/:id/restore', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    repo.setAccountArchived(a.id, false);
    done(req, res, `Shown again · ${a.name}`);
  });

  /** Only one with nothing recorded on it can be deleted (it asks first); otherwise hide it. */
  router.get('/savings/debts/:id/delete', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    renderSheet(req, res, 'debt-delete', { title: `Delete ${a.name}?`, tab: 'savings', a, goal: goalOf(a.id) });
  });

  router.post('/savings/debts/:id/delete', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    const hidden = repo.deleteAccount(a.id) === 'has_entries';
    if (hidden) repo.setAccountArchived(a.id, true);
    done(req, res, `${hidden ? 'Hidden' : 'Deleted'} · ${a.name}`);
  });

  // ---------- the card's / loan's own sheet ----------

  router.get('/savings/debts/:id', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    const today = ctx.today();
    const history = repo.listAccountActivity(a.id).map((e) => ({
      ...e,
      ...historyLine(e, a.kind),
      when: dayLabel(e.date, today),
      future: e.date > today,
    }));
    renderSheet(req, res, 'debt-account', { title: a.name, tab: 'savings', d: viewOf(a), history, shortMonth, thisMonth: ctx.thisMonth() });
  });

  // ---------- payments ----------

  const sources = (): MoneyAccount[] => repo.listAccounts(ctx.today()).filter((x) => isCash(x.kind));
  const payForm = (a: MoneyAccount, values: Record<string, string>, errors: Errors): Record<string, unknown> => ({
    title: `Pay ${a.name}`,
    tab: 'savings',
    d: viewOf(a),
    action: `/savings/debts/${a.id}/pay`,
    values,
    errors,
    sources: sources(),
    choices: payChoices(Math.max(0, a.balanceCents), a.minCents, a.planCents),
  });

  router.get('/savings/debts/:id/pay', (req, res) => {
    const a = debtOr404(req, res, true);
    if (!a) return;
    const owed = Math.max(0, a.balanceCents);
    const usual = a.planCents ?? a.minCents;
    const amount = usual !== null && owed > 0 ? Math.min(usual, owed) : 0;
    renderSheet(req, res, 'debt-pay-form', payForm(a, { amount: amount ? centsToInput(amount) : '', date: ctx.today(), from: '', note: '' }, {}));
  });

  const moveErrors = (e: MoveError): Errors =>
    e === 'more_than_owed' ? { amount: MSG.more_than_owed }
      : e === 'more_than_balance' ? { amount: MSG.more_than_balance }
        : e === 'duplicate' ? { date: MSG.duplicate_interest }
          : e === 'invalid' ? { amount: MSG.amount }
            : e === 'not_found' || e === 'wrong_kind' ? { from: MSG.from }
              : { form: "That couldn't be saved." };

  router.post('/savings/debts/:id/pay', (req, res) => {
    const a = debtOr404(req, res, true);
    if (!a) return;
    const b = body(req);
    const values = { amount: str(b['amount']), date: str(b['date']), from: str(b['from']), note: str(b['note']) };
    const p = paySchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'debt-pay-form', payForm(a, values, errorsFrom(p.error.issues)));
    const fromId = p.data.from === '' ? null : Number(p.data.from);
    if (fromId !== null && !sources().some((s) => s.id === fromId)) {
      return sheetFail(req, res, 'debt-pay-form', payForm(a, values, { from: MSG.from }));
    }
    const r = repo.recordPayment({ fromId, toId: a.id, amountCents: p.data.amount, date: p.data.date, note: p.data.note }, ctx.today());
    if (!r.ok) return sheetFail(req, res, 'debt-pay-form', payForm(a, values, moveErrors(r.error)));
    const owed = owedNow(a.id);
    done(req, res, `Paid ${ctx.money(p.data.amount)} to ${a.name} · ${owed > 0 ? `${ctx.money(owed)} still owed` : 'paid off'}`);
  });

  // ---------- card interest from the statement ----------

  const interestForm = (a: MoneyAccount, values: Record<string, string>, errors: Errors): Record<string, unknown> => ({
    title: `Interest on ${a.name}`,
    tab: 'savings',
    d: viewOf(a),
    action: `/savings/debts/${a.id}/interest`,
    values,
    errors,
  });

  const cardOr404 = (req: Request, res: Response): MoneyAccount | undefined => {
    const a = debtOr404(req, res, true);
    if (a && a.kind !== 'card') {
      notFound(res, 'card');
      return undefined;
    }
    return a;
  };

  router.get('/savings/debts/:id/interest', (req, res) => {
    const a = cardOr404(req, res);
    if (!a) return;
    renderSheet(req, res, 'debt-interest-form', interestForm(a, { amount: '', date: ctx.today(), note: '' }, {}));
  });

  router.post('/savings/debts/:id/interest', (req, res) => {
    const a = cardOr404(req, res);
    if (!a) return;
    const b = body(req);
    const values = { amount: str(b['amount']), date: str(b['date']), note: str(b['note']) };
    const p = interestSchema(ctx.prefs().currency).safeParse(values);
    if (!p.success) return sheetFail(req, res, 'debt-interest-form', interestForm(a, values, errorsFrom(p.error.issues)));
    const r = repo.recordCardInterest({ accountId: a.id, amountCents: p.data.amount, date: p.data.date, note: p.data.note });
    if (!r.ok) return sheetFail(req, res, 'debt-interest-form', interestForm(a, values, moveErrors(r.error)));
    done(req, res, `Interest added · ${a.name}`);
  });

  // ---------- a payment or statement interest entered by mistake ----------

  const debtEntryOr404 = (req: Request, res: Response): DebtEntry | undefined => {
    const id = Number(req.params['id']);
    const e = /^\d{1,15}$/.test(str(req.params['id'])) ? repo.getDebtEntry(id) : undefined;
    if (!e) notFound(res, 'payment');
    return e;
  };

  router.get('/savings/debt-entries/:id/delete', (req, res) => {
    const e = debtEntryOr404(req, res);
    if (!e) return;
    renderSheet(req, res, 'debt-entry-delete', {
      title: e.kind === 'payment' ? 'Delete this payment?' : 'Delete this interest?',
      tab: 'savings',
      e,
      when: dayLabel(e.date, ctx.today()),
    });
  });

  router.post('/savings/debt-entries/:id/delete', (req, res) => {
    const e = debtEntryOr404(req, res);
    if (!e) return;
    repo.deleteDebtEntry(e.id, ctx.today());
    done(req, res, e.kind === 'payment' ? 'Payment deleted' : 'Interest deleted');
  });

  // ---------- payoff goal ----------

  const goalForm = (a: MoneyAccount, values: Record<string, string>, errors: Errors, goal: Goal | null): Record<string, unknown> => ({
    title: goal ? 'Edit payoff goal' : `Pay off ${a.name}`,
    tab: 'savings',
    d: viewOf(a),
    goal,
    action: `/savings/debts/${a.id}/goal`,
    values,
    errors,
    thisMonth: ctx.thisMonth(),
  });

  router.get('/savings/debts/:id/goal', (req, res) => {
    const a = debtOr404(req, res, true);
    if (!a) return;
    const g = goalOf(a.id);
    renderSheet(req, res, 'debt-goal-form', goalForm(a, { name: g?.name ?? '', byMonth: g?.byMonth ?? '' }, {}, g));
  });

  router.post('/savings/debts/:id/goal', (req, res) => {
    const a = debtOr404(req, res, true);
    if (!a) return;
    const g = goalOf(a.id);
    const b = body(req);
    const values = { name: str(b['name']), byMonth: str(b['byMonth']) };
    const p = goalSchema.safeParse(values);
    if (!p.success) return sheetFail(req, res, 'debt-goal-form', goalForm(a, values, errorsFrom(p.error.issues, { name: 'goalName' }), g));
    const byMonth = p.data.byMonth || null;
    const r = g
      ? repo.updateGoal(g.id, { name: p.data.name, byMonth })
      : repo.createGoal({ kind: 'payoff', accountId: a.id, name: p.data.name, byMonth }, ctx.today());
    if (!r.ok) {
      const errors = r.error === 'nothing_owed' ? { form: 'Nothing is owed on it, so there is nothing to pay off.' } : { byMonth: MSG.byMonth };
      return sheetFail(req, res, 'debt-goal-form', goalForm(a, values, errors, g));
    }
    done(req, res, `Goal saved · ${a.name}`);
  });

  /** Deleting a payoff goal asks first (there's no undo). */
  router.get('/savings/debts/:id/goal/delete', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    const g = goalOf(a.id);
    if (!g) return notFound(res, 'goal');
    const q = fromHome(req) ? '?from=home' : '';
    renderSheet(req, res, 'confirm-delete', {
      title: 'Delete the payoff goal?',
      tab: 'savings',
      note: `Only the goal goes: ${a.name} and its payments stay as they are.`,
      action: `/savings/debts/${a.id}/goal/delete${q}`,
      target: fromHome(req) ? '#sheet-body' : '#savings-view',
      swap: fromHome(req) ? 'innerHTML' : 'outerHTML',
      button: 'Delete goal',
      keepHref: `/savings/debts/${a.id}/goal${q}`,
    });
  });

  router.post('/savings/debts/:id/goal/delete', (req, res) => {
    const a = debtOr404(req, res);
    if (!a) return;
    const g = goalOf(a.id);
    if (!g) return notFound(res, 'goal');
    repo.deleteGoal(g.id);
    done(req, res, `Goal deleted · ${a.name}`);
  });

  return router;
}
