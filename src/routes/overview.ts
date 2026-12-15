import { Router } from 'express';
import type { Repo } from '../db/repo.js';
import { currentMonth, isMonth, monthLabel, monthShort, nextMonth, prevMonth, type Month } from '../months.js';
import type { RouteCtx } from './ctx.js';

export interface ChartData {
  donut: { labels: string[]; values: number[]; colors: string[] };
  bars: { labels: string[]; months: string[]; values: number[]; current: number };
}

/** Everything the two charts need, as plain JSON (amounts in cents). */
export function buildChartData(repo: Repo, month: Month): ChartData {
  const spend = repo.spendingByCategory(month);
  const series = repo.spendingSeries(month, 12);
  return {
    donut: {
      labels: spend.map((s) => s.name),
      values: spend.map((s) => s.cents),
      colors: spend.map((s) => s.color),
    },
    bars: {
      labels: series.map((p) => monthShort(p.month)),
      months: series.map((p) => p.month),
      values: series.map((p) => p.cents),
      current: series.length - 1,
    },
  };
}

export function overviewRouter(ctx: RouteCtx): Router {
  const { repo, config } = ctx;
  const router = Router();

  router.get('/', (req, res) => {
    const q = req.query['month'];
    const month: Month = typeof q === 'string' && isMonth(q) ? q : currentMonth(config.TZ, new Date(ctx.now()));
    const spend = repo.spendingByCategory(month);
    const total = spend.reduce((sum, s) => sum + s.cents, 0);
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
        // Real spending never shows as "0%".
        return { ...s, percent, percentLabel: percent === 0 && s.cents > 0 ? '<1%' : `${percent}%` };
      }),
      chartData: buildChartData(repo, month),
    });
  });

  return router;
}
