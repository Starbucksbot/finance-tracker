import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Challenge, StreakBoardRepo } from '../db/repo.js';
import {
  CHALLENGE_KINDS,
  MAX_ACTIVE_CHALLENGES,
  badgeInfo,
  challengeDays,
  challengeTitle,
  countNoSpend,
  daysLeftInWeek,
  longestInMonth,
  monthCalendar,
  nextBadges,
  recapBannerMonth,
  recapMath,
  recapMonthOr,
  streakInfo,
  yearBannerYear,
  type BadgeInfo,
  type ChallengeKind,
  type Streak,
} from '../habits.js';
import { parseAmount } from '../money.js';
import { lastDayOf, monthLabel, monthName, monthStart, nextMonth, prevMonth, shiftDay, shortDate, todayIn, type Month } from '../months.js';
import { isHtmx, notFound, renderSheet, safeBack, sheetDone, sheetFail, type RouteCtx } from './ctx.js';
import { body, str, type FieldErrors } from './form.js';
import { categorySearchHref } from './search.js';

/** The month a badge code is about ('under-budget-2026-11' → '2026-11'), or null. */
const periodOf = (code: string): Month | null => /-(\d{4}-\d{2})$/.exec(code)?.[1] ?? null;
const recapKey = (m: Month): string => `seen:recap:${m}`;
/** Opened while the year is still going ("so far") and after it ended are noted apart. */
export const yearKey = (year: number, soFar: boolean): string => `seen:year:${year}${soFar ? ':sofar' : ''}`;

// ---------- weekly challenges: what the page shows ----------

export interface ChallengeCard {
  id: number;
  title: string;
  /** "3 of 5 days clear", "$40.00 of $100.00" */
  label: string;
  /** "2 days left", "Last day", "Missed", "Won", "Lost" */
  status: string;
  state: Challenge['progress']['state'];
  value: number;
  max: number;
  /** <progress> colour class */
  bar: string;
  days: string;
}

export function challengeCard(ctx: RouteCtx, c: Challenge): ChallengeCard {
  const p = c.progress;
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  let label: string;
  switch (c.kind) {
    case 'no_category':
      label = p.state === 'missed' || p.state === 'lost' ? `Spent on ${c.categoryName ?? 'it'}` : `${p.done} of ${plural(p.goal, 'day', 'days')} clear`;
      break;
    case 'under_amount':
      label = `${ctx.money(p.done)} of ${ctx.money(p.goal)}`;
      break;
    case 'no_spend_days':
      label = `${p.done} of ${p.goal} so far`; // the title already says "3 no-spend days this week"
      break;
    case 'log_every_day':
      label = `${p.done} of ${plural(p.goal, 'day', 'days')} logged`;
      break;
  }
  const status = p.state === 'won' ? 'Won' : p.state === 'lost' ? 'Lost' : p.state === 'missed' ? 'Missed'
    : p.daysAfterToday === 0 ? 'Last day' : `${plural(p.daysAfterToday + 1, 'day', 'days')} left`;
  const max = Math.max(1, p.goal);
  const value = c.kind === 'no_category' && (p.state === 'missed' || p.state === 'lost') ? max : Math.min(p.done, max);
  const bad = p.state === 'missed' || p.state === 'lost';
  const bar = bad ? 'p-over' : c.kind === 'under_amount' && p.done >= p.goal * 0.8 ? 'p-warn' : '';
  return { id: c.id, title: challengeTitle(c, ctx.money), label, status, state: p.state, value, max, bar, days: challengeDays(c) };
}

/** The challenges panel on /progress (also swapped in after a sheet saves). */
export function challengesLocals(ctx: RouteCtx): Record<string, unknown> {
  const { active, lastWeek } = ctx.repo.weekChallenges(ctx.today());
  return {
    challenges: active.map((c) => challengeCard(ctx, c)),
    lastWeek: lastWeek.map((c) => challengeCard(ctx, c)),
    canStart: active.length < MAX_ACTIVE_CHALLENGES,
    maxChallenges: MAX_ACTIVE_CHALLENGES,
  };
}

/** Home's compact challenges card: the active ones (empty when none). */
export const homeChallenges = (ctx: RouteCtx): ChallengeCard[] =>
  ctx.repo.weekChallenges(ctx.today()).active.map((c) => challengeCard(ctx, c));

const MSG = {
  kind: 'Pick a challenge.',
  categoryId: 'Pick a category.',
  amount: 'Enter an amount like 100 or 100.00.',
  days: 'Pick how many days.',
  too_many: `You already have ${MAX_ACTIVE_CHALLENGES} challenges going. Finish or stop one first.`,
  duplicate: 'That challenge is already going this week.',
} as const;

const challengeSchema = z.object({
  kind: z.enum(CHALLENGE_KINDS),
  categoryId: z.string().max(12).optional(),
  amount: z.string().max(40).optional(),
  days: z.string().max(2).optional(),
});

/**
 * Goal milestones (own and shared) earned and not celebrated yet; the ones returned are marked
 * seen, so each is celebrated once. A page view only reads them (badges are brought up to date
 * after each save and by the notifier tick); a save that answers with a page (a sheet's
 * refreshed list) brings them up to date first, so its own milestone shows right away.
 */
export function celebrations(ctx: RouteCtx): BadgeInfo[] {
  const { repo } = ctx;
  repo.badgesBeforeCelebrating(ctx.today());
  const codes = repo.takeMilestones();
  if (!codes.length) return [];
  const names = repo.badgeNames();
  return codes.flatMap((c) => badgeInfo(c, names) ?? []);
}

/**
 * What Home shows above the month: the streak chip, the check-in button, the recap banner and
 * the year in review banner (Dec 26 – Jan 31, until it's opened; only with entries that year).
 */
export function homeHabits(ctx: RouteCtx): {
  streak: Streak;
  recapMonth: Month | null;
  recapTitle: string;
  yearBanner: number | null;
  celebrate: BadgeInfo[];
} {
  const { repo } = ctx;
  const today = ctx.today();
  const celebrate = celebrations(ctx);
  const streak = streakInfo(repo.activityDates(today), today);
  let recapMonth = recapBannerMonth(today);
  if (recapMonth && (repo.hasMark(recapKey(recapMonth)) || repo.countEntriesBetween(recapMonth, recapMonth) === 0)) {
    recapMonth = null;
  }
  let yearBanner = yearBannerYear(today);
  if (yearBanner !== null) {
    const soFar = String(yearBanner) === today.slice(0, 4);
    if (repo.hasMark(yearKey(yearBanner, soFar)) || repo.countEntriesBetween(`${yearBanner}-01`, `${yearBanner}-12`) === 0) yearBanner = null;
  }
  return { streak, recapMonth, recapTitle: recapMonth ? monthName(recapMonth) : '', yearBanner, celebrate };
}

const checkinSchema = z.object({ back: z.string().max(200).optional() });

export function progressRouter(ctx: RouteCtx, board: StreakBoardRepo): Router {
  const { repo } = ctx;
  const router = Router();

  /** The "Start a challenge" sheet's locals. */
  const challengeForm = (values: Record<string, string>, errors: FieldErrors): Record<string, unknown> => {
    const left = daysLeftInWeek(ctx.today());
    return {
      title: 'Start a challenge',
      values,
      errors,
      categories: repo.listCategories({ kind: 'expense' }),
      days: Array.from({ length: left }, (_, i) => i + 1),
      daysLeft: left,
    };
  };
  const challengesDone = (req: Request, res: Response): void =>
    sheetDone(req, res, { view: 'challenges-view', locals: challengesLocals(ctx), url: '/progress' });

  router.get('/progress', (req, res) => {
    const today = ctx.today();
    const thisMonth = ctx.thisMonth();
    const asked = ctx.monthOr(req.query['month']);
    const month = asked > thisMonth ? thisMonth : asked;
    repo.settleChallenges(today); // a week just over: its win is listed with the badges
    const activity = repo.activityDates(today);
    const activeDays = new Set(activity);
    const streak = streakInfo(activity, today);
    const spent = new Set(repo.spentDates(`${month}-01`, lastDayOf(month)));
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
      ...challengesLocals(ctx),
      shareStreak: repo.sharesStreak(),
      board: board.board(ctx.userId(), (tz) => todayIn(tz ?? ctx.config.TZ, new Date(ctx.now()))),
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

  // ---- weekly challenges ----
  router.get('/challenges/new', (req, res) => {
    const first = repo.listCategories({ kind: 'expense' })[0];
    renderSheet(req, res, 'challenge-form', challengeForm(
      { kind: 'no_category', categoryId: first ? String(first.id) : '', amount: '', days: String(Math.min(3, daysLeftInWeek(ctx.today()))) }, {},
    ));
  });

  router.post('/challenges', (req, res) => {
    const b = body(req);
    const values = { kind: str(b['kind']), categoryId: str(b['categoryId']), amount: str(b['amount']), days: str(b['days']) };
    const fail = (errors: FieldErrors): void => sheetFail(req, res, 'challenge-form', challengeForm(values, errors));
    const p = challengeSchema.safeParse(values);
    if (!p.success) return fail({ kind: MSG.kind });
    const kind: ChallengeKind = p.data.kind;
    let categoryId: number | null = null;
    let target: number | null = null;
    if (kind === 'no_category' || kind === 'under_amount') {
      const id = /^\d{1,9}$/.test(values.categoryId) ? Number(values.categoryId) : NaN;
      if (!Number.isInteger(id) || id <= 0) return fail({ categoryId: MSG.categoryId });
      categoryId = id;
    }
    if (kind === 'under_amount') {
      target = parseAmount(values.amount, ctx.prefs().currency);
      if (target === null) return fail({ amount: MSG.amount });
    }
    if (kind === 'no_spend_days') {
      const n = /^\d{1,2}$/.test(values.days) ? Number(values.days) : NaN;
      if (!(n >= 1 && n <= daysLeftInWeek(ctx.today()))) return fail({ days: MSG.days });
      target = n;
    }
    const r = repo.createChallenge({ kind, categoryId, target }, ctx.today());
    if (!r.ok) {
      if (r.error === 'not_found') return fail({ categoryId: MSG.categoryId });
      if (r.error === 'too_many' || r.error === 'duplicate') return fail({ form: MSG[r.error] });
      const field = kind === 'under_amount' ? 'amount' : kind === 'no_spend_days' ? 'days' : 'kind';
      return fail({ [field]: MSG[field] });
    }
    challengesDone(req, res);
  });

  /** This person's challenge from :id (any status), or a 404. */
  const challengeOr404 = (req: Request, res: Response): Challenge | undefined => {
    const raw = req.params['id'] ?? '';
    const c = /^\d{1,9}$/.test(raw) ? repo.getChallenge(Number(raw), ctx.today()) : undefined;
    if (!c) notFound(res, 'challenge');
    return c;
  };

  router.get('/challenges/:id', (req, res) => {
    const c = challengeOr404(req, res);
    if (!c) return;
    renderSheet(req, res, 'challenge-sheet', { title: 'Challenge', challenge: challengeCard(ctx, c), active: c.status === 'active' });
  });

  router.post('/challenges/:id/cancel', (req, res) => {
    const c = challengeOr404(req, res);
    if (!c) return;
    repo.cancelChallenge(c.id);
    if (!isHtmx(req)) return res.redirect(303, '/progress');
    challengesDone(req, res);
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
    repo.settleChallenges(today);
    const totals = repo.monthTotals(month);
    const prevSpentCents = repo.monthTotals(prevMonth(month)).spentCents;
    const savedCents = repo.savedInMonth(month);
    const activity = repo.activityDates(today);
    const spent = new Set(repo.spentDates(`${month}-01`, lastDayOf(month)));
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
      biggest: repo.spendingByCategory(month).slice(0, 1)
        .map((b) => ({ ...b, href: categorySearchHref(b.categoryId, monthStart(month), lastDayOf(month), 'recap') }))[0] ?? null,
      noSpendDays: countNoSpend(month, spent, new Set(activity), lastDayOf(month)),
      longestStreak: longestInMonth(activity, month, today),
      badges: repo.listBadges()
        .filter((b) => (periodOf(b.code) ?? b.earnedOn.slice(0, 7)) === month)
        .flatMap((b) => badgeInfo(b.code, names) ?? []),
    });
  });

  return router;
}
