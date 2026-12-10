import { Router, type Request } from 'express';
import { buildCsv, csvFilename } from '../csv.js';
import { currentMonth, isMonth, monthLabel, monthName, shiftMonth, type Month } from '../months.js';
import { isHtmx, type RouteCtx } from './ctx.js';

const RANGE_ERROR = "Pick a start month that's the same as or before the end month.";

export function exportRouter(ctx: RouteCtx): Router {
  const { repo, config } = ctx;
  const router = Router();
  const nowMonth = (): Month => currentMonth(config.TZ, new Date(ctx.now()));

  const range = (req: Request): { from: Month; to: Month } | null => {
    const from = req.query['from'];
    const to = req.query['to'];
    if (typeof from !== 'string' || typeof to !== 'string') return null;
    if (!isMonth(from) || !isMonth(to) || from > to) return null;
    return { from, to };
  };

  /** "January to March 2026", "March 2026", "November 2025 to February 2026" */
  function describe(from: Month, to: Month): string {
    if (from === to) return monthLabel(from);
    if (from.slice(0, 4) === to.slice(0, 4)) return `${monthName(from)} to ${monthLabel(to)}`;
    return `${monthLabel(from)} to ${monthLabel(to)}`;
  }

  function summary(req: Request): Record<string, unknown> {
    const r = range(req);
    if (!r) return { error: RANGE_ERROR };
    const n = repo.countEntriesBetween(r.from, r.to);
    return { count: n, what: describe(r.from, r.to), filename: csvFilename(r.from, r.to) };
  }

  router.get('/export', (req, res) => {
    const m = nowMonth();
    const quick = {
      thisMonth: { from: m, to: m },
      last3: { from: shiftMonth(m, -2), to: m },
      thisYear: { from: `${m.slice(0, 4)}-01`, to: m },
    };
    const from = typeof req.query['from'] === 'string' ? req.query['from'] : quick.last3.from;
    const to = typeof req.query['to'] === 'string' ? req.query['to'] : quick.last3.to;
    req.query['from'] = from;
    req.query['to'] = to;
    res.render('export', {
      title: 'Export',
      tab: 'more',
      from,
      to,
      quick,
      activeQuick: (['thisMonth', 'last3', 'thisYear'] as const).find((k) => quick[k].from === from && quick[k].to === to) ?? '',
      ...summary(req),
    });
  });

  router.get('/export/summary', (req, res) => {
    if (!isHtmx(req)) {
      res.redirect(302, `/export?from=${encodeURIComponent(String(req.query['from'] ?? ''))}&to=${encodeURIComponent(String(req.query['to'] ?? ''))}`);
      return;
    }
    res.render('partials/export-summary', summary(req));
  });

  router.get('/export.csv', (req, res) => {
    const r = range(req);
    if (!r) {
      res.status(400).render('error', { title: 'Check the months', message: RANGE_ERROR });
      return;
    }
    const csv = buildCsv(repo.listEntriesBetween(r.from, r.to));
    res
      .status(200)
      .set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${csvFilename(r.from, r.to)}"`,
        'Cache-Control': 'no-store',
      })
      .send(csv);
  });

  return router;
}
