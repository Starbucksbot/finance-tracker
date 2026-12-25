import { Router, type Response } from 'express';
import { currencySymbol } from '../money.js';
import { lastDayOf, monthLabel, monthName, monthStart, monthShort, nextMonth, prevMonth, shiftDay, type Month } from '../months.js';
import { PACE_H, PACE_PAD, PACE_W, paceChart } from '../pace.js';
import { daysInMonth, weekdayOf } from '../recurring.js';
import type { RouteCtx } from './ctx.js';
import { comingUp, projectedBills } from './bills.js';
import { debtsLocals } from './debts.js';
import { homeChallenges, homeHabits } from './progress.js';
import { categorySearchHref } from './search.js';

/** The big number on top of Home's chart (see the "Pace" layout in views/home.ejs). */
export type HomeHero =
  | { kind: 'setup'; billsOnly: boolean }
  | { kind: 'today'; over: boolean; label: string; amount: string; detail: string }
  | { kind: 'month'; label: string; amount: string; negative: boolean; detail: string };

/**
 * The Home daily card: everyday spending money for today. Repeating bills (rent on repeat, say)
 * in budgeted categories are set aside first and never count as today's spending, so the number
 * doesn't swing on the day a bill is entered. `setup` when no category has a limit this month
 * (`billsOnly`: the only limits are taken up by repeating bills).
 */
export function dailyCard(ctx: RouteCtx): HomeHero {
  const a = ctx.repo.dailyAmount(ctx.today());
  if (a.monthBudgetCents <= 0 || a.dailyCents === null || a.leftTodayCents === null) return { kind: 'setup', billsOnly: a.billsCents > 0 };
  const over = a.leftTodayCents < 0;
  const perDay = a.daysLeft === 1
    ? `${ctx.money(a.dailyCents)} for the last day of the month`
    : `${ctx.money(a.dailyCents)} a day for the ${a.daysLeft} days left`;
  const bills = a.billsCents > 0 ? ` · ${ctx.money(a.billsCents)} of repeating bills set aside` : '';
  return {
    kind: 'today',
    over,
    label: over ? 'Over for today by' : 'Left for today',
    amount: ctx.money(Math.abs(a.leftTodayCents)),
    detail: `${perDay}${bills} · ${a.spentTodayCents > 0 ? `${ctx.money(a.spentTodayCents)} spent today` : 'nothing spent today'}`,
  };
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** "$1k", "$2.5k", "$500" — the chart's side labels. */
function axisLabel(cents: number, currency: string): string {
  const sym = currencySymbol(currency);
  const n = (v: number): string => (Math.round(v * 10) / 10).toString();
  return cents >= 100_000 ? `${sym}${n(cents / 100_000)}k` : `${sym}${n(cents / 100)}`;
}

/** Spending against the budget line: under, over or on it (within $1). */
function vsBudget(ctx: RouteCtx, planCents: number | null, outCents: number): { text: string; short: string; label: string; cls: string } | null {
  if (planCents === null) return null;
  const diff = planCents - outCents;
  if (Math.abs(diff) < 100) return { text: 'Right on budget', short: 'On budget', label: 'Budget', cls: '' };
  return diff > 0
    ? { text: `${ctx.money(diff)} under budget`, short: ctx.money(diff), label: 'Under budget', cls: 't-ok' }
    : { text: `${ctx.money(-diff)} over budget`, short: ctx.money(-diff), label: 'Over budget', cls: 't-bad' };
}

/**
 * One month of Home's chart, ready for the view: the SVG paths (src/pace.ts), the readout for the
 * day shown first, and every day's numbers for app.js to show while the chart is scrubbed.
 */
export function paceView(ctx: RouteCtx, month: Month, key: string, tabLabel: string) {
  const { repo } = ctx;
  const n = daysInMonth(month);
  const thisMonth = ctx.thisMonth();
  const todayDate = ctx.today();
  const today = month === thisMonth ? Number(todayDate.slice(8, 10)) : null;
  const known = month < thisMonth ? n : today ?? 0;
  const zeros = (): number[] => Array.from({ length: n }, () => 0);
  const inDays = zeros();
  const outDays = zeros();
  const billOutDays = zeros();
  for (const t of repo.dailyTotals(month)) {
    const i = Number(t.date.slice(8, 10)) - 1;
    inDays[i] = t.inCents;
    outDays[i] = t.outCents;
    billOutDays[i] = t.billCents;
  }
  const mp = repo.monthPlan(month);
  let plan: { everydayCents: number; billsByDay: number[] } | null = null;
  if (mp) {
    const billsByDay = zeros();
    for (const b of mp.bills) { const i = Number(b.date.slice(8, 10)) - 1; billsByDay[i] = (billsByDay[i] ?? 0) + b.cents; }
    plan = { everydayCents: mp.everydayCents, billsByDay };
  }
  const futureIn = zeros();
  const futureOut = zeros();
  if (today !== null && today < n) {
    for (const b of projectedBills(ctx, shiftDay(todayDate, 1), lastDayOf(month))) {
      const i = Number(b.date.slice(8, 10)) - 1;
      if (b.kind === 'income') futureIn[i] = (futureIn[i] ?? 0) + b.amountCents;
      else if (b.kind === 'expense') futureOut[i] = (futureOut[i] ?? 0) + b.amountCents;
    }
  }
  const chart = paceChart({ n, today, known, inDays, outDays, billOutDays, plan, futureIn, futureOut });
  const mon = monthShort(month);
  const title = (d: number, future: boolean): string => {
    if (today !== null && d === today) return `Today, ${mon} ${d}`;
    if (future) return `${mon} ${d}, at this pace`;
    return `${WEEKDAY[weekdayOf(`${month}-${String(d).padStart(2, '0')}`)]}, ${mon} ${d}`;
  };
  const days = chart.days.map((d) => {
    const b = vsBudget(ctx, d.planCents, d.outCents);
    const soFar = d.future ? 'by then' : 'so far';
    return {
      t: title(d.day, d.future),
      i: ctx.money(d.inCents),
      o: ctx.money(d.outCents),
      s: soFar,
      bl: b?.label ?? '',
      bs: b?.short ?? '',
      bc: b?.cls ?? '',
      bt: b?.text ?? '',
      x: Math.round(d.x * 10) / 10,
      yi: Math.round(d.yIn * 10) / 10,
      yo: Math.round(d.yOut * 10) / 10,
      yp: d.yPlan === null ? null : Math.round(d.yPlan * 10) / 10,
      f: d.future,
    };
  });
  const shown = Math.max(1, chart.known);
  const first = days[shown - 1] as (typeof days)[number];
  const last = chart.days[n - 1] as (typeof chart.days)[number];
  const end = chart.days[shown - 1] as (typeof chart.days)[number];
  const name = monthName(month);
  let summary: string;
  if (today !== null) {
    summary = `${name} so far, day by day. By today ${first.i} came in and ${first.o} went out.`
      + (end.planCents !== null ? ` The budget had ${ctx.money(end.planCents)} out by now.` : '')
      + (today < n ? ` At this pace about ${ctx.money(last.outCents)} goes out by ${mon} ${n}.` : '');
  } else if (chart.known === 0) {
    summary = `${name} hasn't started yet.`;
  } else {
    summary = `${name}, day by day. ${first.i} came in and ${first.o} went out.`
      + (end.planCents !== null ? ` The budget was ${ctx.money(end.planCents)}.` : '');
  }
  const currency = ctx.prefs().currency;
  return {
    key,
    tabLabel,
    month,
    mon,
    chart,
    grid: chart.grid.map((g) => ({ y: Math.round(g.y * 10) / 10, label: axisLabel(g.cents, currency) })),
    first,
    days,
    summary,
    hasPlan: plan !== null,
    hasPace: chart.projOut !== null,
  };
}

/** How far a month's spending is from its budget line at today (or the month's end). */
function heroBadge(ctx: RouteCtx, view: ReturnType<typeof paceView>): { text: string; cls: string } | null {
  const d = view.chart.days[Math.max(1, view.chart.known) - 1];
  if (!d || view.chart.known === 0) return null;
  const b = vsBudget(ctx, d.planCents, d.outCents);
  return b ? { text: `${b.text}${view.chart.today !== null ? ' this month' : ''}`, cls: b.cls } : null;
}

/**
 * Everything views/partials/home-view.ejs needs for `month`: the Home page itself, and a save
 * made in a sheet over Home (entries, cards and loans), which sends the view back in the same
 * response (views/partials/home-saved.ejs) instead of making Home fetch itself again.
 * Building it marks goal milestones as celebrated (they show once), as loading Home does.
 */
export function homeLocals(ctx: RouteCtx, month: Month): Record<string, unknown> {
  const { repo } = ctx;
  const spend = repo.spendingByCategory(month);
  const total = spend.reduce((sum, s) => sum + s.cents, 0);
  // Newest first; the year shows only where it differs from the month on screen.
  const series = repo.spendingSeries(month, 12).reverse();
  const year = month.slice(0, 4);
  // The daily amount, what's coming up, cards and savings are about today: the current month only.
  const current = month === ctx.thisMonth();
  const totals = repo.monthTotals(month);
  const charts = [
    paceView(ctx, month, 'this', current ? 'This month' : monthName(month)),
    paceView(ctx, prevMonth(month), 'last', current ? 'Last month' : monthName(prevMonth(month))),
  ];
  const main = charts[0] as ReturnType<typeof paceView>;
  let hero: HomeHero;
  if (current) hero = dailyCard(ctx);
  else {
    const net = totals.netCents;
    hero = {
      kind: 'month',
      label: `Left over in ${monthName(month)}`,
      amount: `${net > 0 ? '+' : net < 0 ? '−' : ''}${ctx.money(Math.abs(net))}`,
      negative: net < 0,
      detail: `${ctx.money(totals.incomeCents)} came in and ${ctx.money(totals.spentCents)} went out.`,
    };
  }
  let money: Record<string, unknown> = { debts: [], owedCents: 0, savings: null };
  if (current) {
    const today = ctx.today();
    const goals = repo.listGoals(today);
    const { debts, owedCents } = debtsLocals(ctx, goals);
    const o = repo.savingsOverview(today);
    const goal = goals.find((g) => g.kind === 'save' && g.progress.status !== 'done') ?? goals.find((g) => g.kind === 'save') ?? null;
    money = {
      debts,
      owedCents,
      savings: o.accounts.length ? { totalCents: o.totalCents, goal, pct: goal ? Math.round(goal.progress.pct * 100) : 0 } : null,
    };
  }
  return {
    month,
    current,
    monthTitle: monthLabel(month),
    monthName: monthName(month),
    prev: prevMonth(month),
    next: nextMonth(month),
    totals,
    // Left over is income − spending; what went into savings came out of it (shown under it)
    savedCents: repo.savedInMonth(month),
    hero,
    badge: heroBadge(ctx, main),
    charts,
    W: PACE_W,
    H: PACE_H,
    PAD: PACE_PAD,
    ...money,
    spend: spend.map((s) => {
      const percent = total ? Math.round((s.cents / total) * 100) : 0;
      // Real spending never shows as "0%", and always gets a sliver of bar.
      return { ...s, href: categorySearchHref(s.categoryId, monthStart(month), lastDayOf(month), 'home'), percent, bar: s.cents > 0 ? Math.max(percent, 1) : 0, percentLabel: percent === 0 && s.cents > 0 ? '<1%' : `${percent}%` };
    }),
    series: series.map((p) => ({
      ...p,
      label: p.month.slice(0, 4) === year ? monthShort(p.month) : `${monthShort(p.month)} ${p.month.slice(0, 4)}`,
    })),
    // <progress> needs max > 0 even when nothing was spent all year.
    seriesMax: Math.max(1, ...series.map((p) => p.cents)),
    ...homeHabits(ctx),
    coming: current ? comingUp(ctx) : null,
    challenges: current ? homeChallenges(ctx) : [],
  };
}

/** Where a sheet save lands on Home: `back` like '/' or '/?month=2026-02', else null (not Home). */
export function homeMonthOf(ctx: RouteCtx, back: string | null): Month | null {
  const m = back === null ? null : /^\/(?:\?(.*))?$/.exec(back);
  if (!m) return null;
  return ctx.monthOr(new URLSearchParams(m[1] ?? '').get('month'));
}

/**
 * htmx answer to a save made in a sheet over Home: the sheet closes (HX-Trigger), Home's view
 * for `month` is swapped in for #home-view and the toast shows, all in this one response.
 * `here`: Home's own address (the "Nothing spent today" form goes back to it), not this POST's.
 */
export function sendHomeSaved(ctx: RouteCtx, res: Response, month: Month, toast: Record<string, unknown>, here = '/'): void {
  res.set({ 'HX-Trigger': 'closeSheet', 'HX-Retarget': '#home-view', 'HX-Reswap': 'outerHTML' });
  res.render('partials/home-saved', { ...homeLocals(ctx, month), here, toast });
}

export function overviewRouter(ctx: RouteCtx): Router {
  const router = Router();

  router.get('/', (req, res) => {
    res.render('home', { title: 'Overview', tab: 'overview', ...homeLocals(ctx, ctx.monthOr(req.query['month'])) });
  });

  return router;
}
