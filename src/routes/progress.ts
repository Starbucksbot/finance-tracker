import { Router } from 'express';
import { z } from 'zod';
import {
  badgeInfo,
  countNoSpend,
  longestInMonth,
  monthCalendar,
  nextBadges,
  recapBannerMonth,
  recapMath,
  recapMonthOr,
  streakInfo,
  type BadgeInfo,
  type Streak,
} from '../habits.js';
import { monthLabel, monthName, nextMonth, prevMonth, shiftDay, shortDate, type Month } from '../months.js';
import { daysInMonth } from '../recurring.js';
import { safeBack, type RouteCtx } from './ctx.js';

const lastDay = (m: Month): string => `${m}-${String(daysInMonth(m)).padStart(2, '0')}`;
/** The month a badge code is about ('under-budget-2026-11' → '2026-11'), or null. */
const periodOf = (code: string): Month | null => /-(\d{4}-\d{2})$/.exec(code)?.[1] ?? null;
const recapKey = (m: Month): string => `seen:recap:${m}`;

/**
 * Goal milestones (own and shared) earned and not celebrated yet. Badges are brought up to date
 * first; the ones returned are marked seen, so each is celebrated once.
 */
export function celebrations(ctx: RouteCtx): BadgeInfo[] {
  const { repo } = ctx;
  repo.checkBadges(ctx.today());
  const codes = repo.takeMilestones();
  if (!codes.length) return [];
  const names = repo.badgeNames();
  return codes.flatMap((c) => badgeInfo(c, names) ?? []);
}

/** What Home shows above the month: the streak chip, the check-in button and the recap banner. */
export function homeHabits(ctx: RouteCtx): { streak: Streak; recapMonth: Month | null; recapTitle: string; celebrate: BadgeInfo[] } {
  const { repo } = ctx;
  const today = ctx.today();
  const celebrate = celebrations(ctx);
  const streak = streakInfo(repo.activityDates(today), today);
  let recapMonth = recapBannerMonth(today);
  if (recapMonth && (repo.hasMark(recapKey(recapMonth)) || repo.countEntriesBetween(recapMonth, recapMonth) === 0)) {
    recapMonth = null;
  }
  return { streak, recapMonth, recapTitle: recapMonth ? monthName(recapMonth) : '', celebrate };
}

const checkinSchema = z.object({ back: z.string().max(200).optional() });

export function progressRouter(ctx: RouteCtx): Router {
  const { repo } = ctx;
  const router = Router();

  router.get('/progress', (req, res) => {
    const today = ctx.today();
    const thisMonth = ctx.thisMonth();
    const asked = ctx.monthOr(req.query['month']);
    const month = asked > thisMonth ? thisMonth : asked;
    repo.checkBadges(today);
    const activity = repo.activityDates(today);
    const activeDays = new Set(activity);
    const streak = streakInfo(activity, today);
    const spent = new Set(repo.spentDates(`${month}-01`, lastDay(month)));
    const spentThisMonth = month === thisMonth ? spent : new Set(repo.spentDates(`${thisMonth}-01`, today));
    const names = repo.badgeNames();
    const earned = repo.listBadges();
    const goals = repo.listGoals(today).filter((g) => g.kind === 'save');
    res.render('progress', {
      title: 'Progress',
      tab: 'more',
      today,
      streak,
      month,
      monthTitle: monthLabel(month),
      prev: prevMonth(month),
      next: month < thisMonth ? nextMonth(month) : null,
      calendar: monthCalendar(month, today, spent, activeDays),
      noSpendDays: countNoSpend(month, spent, activeDays, today),
      badges: earned.flatMap((b) => {
        const info = badgeInfo(b.code, names);
        return info ? [{ ...info, earnedOn: shortDate(b.earnedOn) }] : [];
      }),
      upcoming: nextBadges(
        {
          today,
          streak,
          noSpendThisMonth: countNoSpend(thisMonth, spentThisMonth, activeDays, shiftDay(today, -1)),
          hasBudgetThisMonth: repo.budgetProgress(thisMonth).some((r) => r.limitCents !== null),
          goals: goals.map((g) => ({ id: g.id, name: g.name || g.accountName, pct: g.progress.pct })),
        },
        new Set(earned.map((b) => b.code)),
      ),
      shortDate,
    });
  });

  // "Nothing spent today": a check-in for today (a second tap changes nothing).
  router.post('/checkin', (req, res) => {
    const parsed = checkinSchema.safeParse(req.body);
    const back = (parsed.success ? safeBack(parsed.data.back) : null) ?? '/progress';
    repo.checkIn(ctx.today());
    res.redirect(303, back);
  });

  router.get('/recap', (req, res) => {
    const today = ctx.today();
    const month = recapMonthOr(req.query['month'], today);
    repo.checkBadges(today);
    const totals = repo.monthTotals(month);
    const prevSpentCents = repo.monthTotals(prevMonth(month)).spentCents;
    const savedCents = repo.savedInMonth(month);
    const activity = repo.activityDates(today);
    const spent = new Set(repo.spentDates(`${month}-01`, lastDay(month)));
    const names = repo.badgeNames();
    repo.mark(recapKey(month));
    res.render('recap', {
      title: `${monthLabel(month)} recap`,
      tab: 'more',
      month,
      monthTitle: monthLabel(month),
      monthOnly: monthName(month),
      prevTitle: monthName(prevMonth(month)),
      prev: prevMonth(month),
      next: month < recapMonthOr(undefined, today) ? nextMonth(month) : null,
      totals,
      savedCents,
      prevSpentCents,
      ...recapMath({ incomeCents: totals.incomeCents, spentCents: totals.spentCents, savedCents, prevSpentCents }),
      biggest: repo.spendingByCategory(month)[0] ?? null,
      noSpendDays: countNoSpend(month, spent, new Set(activity), lastDay(month)),
      longestStreak: longestInMonth(activity, month, today),
      badges: repo.listBadges()
        .filter((b) => (periodOf(b.code) ?? b.earnedOn.slice(0, 7)) === month)
        .flatMap((b) => badgeInfo(b.code, names) ?? []),
    });
  });

  return router;
}
