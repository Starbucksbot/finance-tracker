import { Router } from 'express';
import { badgeInfo, latestReviewYear, longestBetween, noSpendInYear, reviewYearOr, yearMath } from '../habits.js';
import { monthName, shortDate } from '../months.js';
import type { RouteCtx } from './ctx.js';
import { yearKey } from './progress.js';
import { categorySearchHref } from './search.js';

/** The year a badge code is about ('under-budget-2026-11' → '2026'), else the year it was earned. */
const yearOfBadge = (code: string, earnedOn: string): string => /-(\d{4})-\d{2}$/.exec(code)?.[1] ?? earnedOn.slice(0, 4);

/**
 * GET /year?year=YYYY: the person's year in review. Past years, and the current one from Dec 1
 * ("so far"). Opening it hides the Home banner for that year.
 */
export function yearRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  router.get('/year', (req, res) => {
    const today = ctx.today();
    const year = reviewYearOr(req.query['year'], today);
    const soFar = String(year) === today.slice(0, 4);
    const first = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;
    const until = yearEnd < today ? yearEnd : today;
    repo.settleChallenges(today); // a week just over: its win shows in the badges and the count
    const math = yearMath(repo.yearMonths(year));
    const top = repo.spendingByCategoryBetween(first, yearEnd, 5);
    const topMax = Math.max(1, ...top.map((t) => t.cents));
    const activity = repo.activityDates(until);
    const spent = new Set(repo.spentDates(first, until));
    const biggest = repo.biggestExpenseBetween(first, yearEnd);
    const names = repo.badgeNames();
    repo.mark(yearKey(year, soFar));
    res.render('year', {
      title: `${year} in review`,
      tab: 'more',
      year,
      soFar,
      prev: year > 1970 ? year - 1 : null,
      next: year < latestReviewYear(today) ? year + 1 : null,
      ...math,
      bestTitle: math.best ? monthName(math.best.month) : '',
      toughestTitle: math.toughest ? monthName(math.toughest.month) : '',
      top: top.map((t) => ({ ...t, href: categorySearchHref(t.categoryId, first, yearEnd, 'year'), bar: t.cents > 0 ? Math.max(1, Math.round((t.cents / topMax) * 100)) : 0 })),
      biggest: biggest ? { ...biggest, when: shortDate(biggest.date) } : null,
      longestStreak: longestBetween(activity, first, yearEnd, today),
      noSpendDays: noSpendInYear(year, spent, new Set(activity), until),
      badges: repo.listBadges()
        .filter((b) => yearOfBadge(b.code, b.earnedOn) === String(year))
        .flatMap((b) => badgeInfo(b.code, names) ?? []),
      challengesWon: repo.challengesWonBetween(first, yearEnd),
    });
  });

  return router;
}
