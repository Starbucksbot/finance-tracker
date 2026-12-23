import { Router } from 'express';
import { monthLabel, monthShort, nextMonth, prevMonth } from '../months.js';
import type { RouteCtx } from './ctx.js';
import { comingUp } from './bills.js';
import { homeChallenges, homeHabits } from './progress.js';

/** The Home daily card's lines, or `setUp` when no category has a limit this month. */
export function dailyCard(ctx: RouteCtx): { setUp: true } | { setUp: false; over: boolean; headline: string; detail: string } {
  const a = ctx.repo.dailyAmount(ctx.today());
  if (a.monthBudgetCents <= 0 || a.dailyCents === null || a.leftTodayCents === null) return { setUp: true };
  const over = a.leftTodayCents < 0;
  const perDay = a.daysLeft === 1
    ? `${ctx.money(a.dailyCents)} for the last day of the month`
    : `${ctx.money(a.dailyCents)} a day for the ${a.daysLeft} days left`;
  return {
    setUp: false,
    over,
    headline: over ? `${ctx.money(-a.leftTodayCents)} over today` : `${ctx.money(a.leftTodayCents)} left today`,
    detail: `${perDay} · ${a.spentTodayCents > 0 ? `${ctx.money(a.spentTodayCents)} spent today` : 'nothing spent today'}`,
  };
}

export function overviewRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  router.get('/', (req, res) => {
    const month = ctx.monthOr(req.query['month']);
    const spend = repo.spendingByCategory(month);
    const total = spend.reduce((sum, s) => sum + s.cents, 0);
    // Newest first; the year shows only where it differs from the month on screen.
    const series = repo.spendingSeries(month, 12).reverse();
    const year = month.slice(0, 4);
    // The daily amount and what's coming up are about today: the current month only.
    const current = month === ctx.thisMonth();
    res.render('home', {
      title: 'Overview',
      tab: 'overview',
      month,
      monthTitle: monthLabel(month),
      prev: prevMonth(month),
      next: nextMonth(month),
      totals: repo.monthTotals(month),
      spend: spend.map((s) => {
        const percent = total ? Math.round((s.cents / total) * 100) : 0;
        // Real spending never shows as "0%", and always gets a sliver of bar.
        return { ...s, percent, bar: s.cents > 0 ? Math.max(percent, 1) : 0, percentLabel: percent === 0 && s.cents > 0 ? '<1%' : `${percent}%` };
      }),
      series: series.map((p) => ({
        ...p,
        label: p.month.slice(0, 4) === year ? monthShort(p.month) : `${monthShort(p.month)} ${p.month.slice(0, 4)}`,
      })),
      // <progress> needs max > 0 even when nothing was spent all year.
      seriesMax: Math.max(1, ...series.map((p) => p.cents)),
      ...homeHabits(ctx),
      daily: current ? dailyCard(ctx) : null,
      coming: current ? comingUp(ctx) : null,
      challenges: current ? homeChallenges(ctx) : [],
    });
  });

  return router;
}
