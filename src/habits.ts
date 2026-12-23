/**
 * Habits: streaks, the no-spend calendar, badges and the monthly recap. Pure functions (no SQL):
 * the repo supplies the dates and numbers. Dates are 'YYYY-MM-DD' in the person's time zone,
 * months 'YYYY-MM'.
 *
 * An activity day is a day with at least one entry the person made themselves (spending, income,
 * money added to or taken out of savings; repeating entries don't count) or a "Nothing spent
 * today" check-in.
 */
import { monthLabel, nextDay, nextMonth, prevMonth, shiftDay, shortDate, type Month } from './months.js';
import { daysInMonth, weekdayOf } from './recurring.js';

/** Missed single days bridged automatically, per calendar month. */
export const FREEZES_PER_MONTH = 2;
export const STREAK_TARGETS = [7, 30, 100, 365] as const;
export const NO_SPEND_TARGETS = [5, 10] as const;
export const GOAL_STEPS = [25, 50, 75, 100] as const;

// ---------- streaks ----------

export interface Streak {
  /** Activity days in the streak that's still going (0 = none). */
  current: number;
  /** The longest streak ever (activity days). */
  longest: number;
  /** Freezes not yet used in today's month. */
  freezesLeft: number;
  /** Today is already an activity day. */
  todayDone: boolean;
  /** Missed days that were bridged (oldest first). */
  frozen: string[];
}

interface Walk {
  run: number;
  longest: number;
  used: Map<Month, number>;
  frozen: string[];
}

/**
 * Walks every day from the first activity day (or `from`) to `to`.
 * - An activity day adds one to the streak.
 * - `today` with nothing yet never breaks it ("keep it going today").
 * - A missed single day (the next day is an activity day, or is today) is bridged while that
 *   calendar month has freezes left. It adds nothing to the count.
 * - Anything else (two missed days in a row, no freezes left) breaks it.
 */
function walk(days: ReadonlySet<string>, from: string, to: string, today: string): Walk {
  const out: Walk = { run: 0, longest: 0, used: new Map(), frozen: [] };
  for (let d = from; d <= to; d = nextDay(d)) {
    if (days.has(d)) {
      out.run += 1;
      out.longest = Math.max(out.longest, out.run);
      continue;
    }
    if (d === today) continue;
    const next = nextDay(d);
    const month = d.slice(0, 7);
    const used = out.used.get(month) ?? 0;
    if (out.run > 0 && (days.has(next) || next === today) && used < FREEZES_PER_MONTH) {
      out.used.set(month, used + 1);
      out.frozen.push(d);
    } else {
      out.run = 0;
    }
  }
  return out;
}

/** Activity dates on or before `to`, as a set, plus the first one. */
function prepare(activity: Iterable<string>, to: string): { days: Set<string>; first: string | null } {
  const days = new Set<string>();
  let first: string | null = null;
  for (const d of activity) {
    if (d > to) continue;
    days.add(d);
    if (first === null || d < first) first = d;
  }
  return { days, first };
}

/** The streak as of `today`. Dates after today are ignored. */
export function streakInfo(activity: Iterable<string>, today: string): Streak {
  const { days, first } = prepare(activity, today);
  const thisMonth = today.slice(0, 7);
  if (first === null) return { current: 0, longest: 0, freezesLeft: FREEZES_PER_MONTH, todayDone: false, frozen: [] };
  const w = walk(days, first, today, today);
  return {
    current: w.run,
    longest: w.longest,
    freezesLeft: Math.max(0, FREEZES_PER_MONTH - (w.used.get(thisMonth) ?? 0)),
    todayDone: days.has(today),
    frozen: w.frozen,
  };
}

/**
 * The longest streak from `first` to `last` (both inclusive; days outside don't count, the same
 * freeze rules). Days after today are ignored.
 */
export function longestBetween(activity: Iterable<string>, first: string, last: string, today: string): number {
  const end = last < today ? last : today;
  if (end < first) return 0;
  const { days } = prepare(activity, end);
  return walk(days, first, end, today).longest;
}

/** The longest streak inside one month (days outside it don't count; the same freeze rules). */
export function longestInMonth(activity: Iterable<string>, month: Month, today: string): number {
  return longestBetween(activity, `${month}-01`, `${month}-${String(daysInMonth(month)).padStart(2, '0')}`, today);
}

// ---------- no-spend days and the calendar ----------

/**
 * - nospend: an activity day (something logged, or "Nothing spent today") with no spending;
 * - spent: something was spent (repeating entries included);
 * - blank: nothing logged and nothing spent — the app can't tell, so it isn't counted
 *   (this includes every day before the person started);
 * - future: still to come.
 */
export type DayState = 'nospend' | 'spent' | 'blank' | 'future';

export interface CalendarDay {
  date: string;
  day: number;
  state: DayState;
  /** An activity day (something logged, or a check-in). */
  logged: boolean;
  today: boolean;
}

export interface Calendar {
  /** Empty cells before the 1st (weeks start on Sunday). */
  lead: number;
  days: CalendarDay[];
}

/** A no-spend day: the person logged something or checked in, and nothing was spent. */
const isNoSpend = (date: string, spentDates: ReadonlySet<string>, activity: ReadonlySet<string>): boolean =>
  activity.has(date) && !spentDates.has(date);

/** Every day of `month`, in the same terms countNoSpend counts (so the grid and the number agree). */
export function monthCalendar(
  month: Month,
  today: string,
  spentDates: ReadonlySet<string>,
  activity: ReadonlySet<string>,
): Calendar {
  const days: CalendarDay[] = [];
  const n = daysInMonth(month);
  for (let i = 1; i <= n; i++) {
    const date = `${month}-${String(i).padStart(2, '0')}`;
    const state: DayState = date > today
      ? 'future'
      : spentDates.has(date) ? 'spent' : isNoSpend(date, spentDates, activity) ? 'nospend' : 'blank';
    days.push({ date, day: i, state, logged: date <= today && activity.has(date), today: date === today });
  }
  return { lead: weekdayOf(`${month}-01`), days };
}

/**
 * No-spend days in `month` up to `until` (inclusive): activity days without spending. A day the
 * person didn't open the app at all isn't one — not logging is never rewarded.
 */
export function countNoSpend(month: Month, spentDates: ReadonlySet<string>, activity: ReadonlySet<string>, until: string): number {
  let n = 0;
  const total = daysInMonth(month);
  for (let i = 1; i <= total; i++) {
    const date = `${month}-${String(i).padStart(2, '0')}`;
    if (date > until) break;
    if (isNoSpend(date, spentDates, activity)) n += 1;
  }
  return n;
}

// ---------- badges ----------

export interface BadgeNames {
  goals?: ReadonlyMap<number, string>;
  household?: ReadonlyMap<number, string>;
  categories?: ReadonlyMap<number, string>;
  /** Weekly challenges by id: their title without amounts (challengeTitle with no `money`). */
  challenges?: ReadonlyMap<number, string>;
}

export interface BadgeInfo {
  code: string;
  name: string;
  description: string;
  /** Goal milestones (own and shared): celebrated once on Savings/Home. */
  milestone: boolean;
}

const monthText = (m: string): string => monthLabel(m);

/**
 * Every badge: its code pattern, name and description. Codes embed the period or target, so
 * each one is earned at most once.
 */
const BADGES: Array<{
  pattern: RegExp;
  milestone?: boolean;
  name: (m: RegExpExecArray, names: BadgeNames) => string;
  description: (m: RegExpExecArray, names: BadgeNames) => string;
}> = [
  {
    pattern: /^streak-(\d+)$/,
    name: (m) => `${m[1]}-day streak`,
    description: (m) => `Kept your records going ${m[1]} days in a row.`,
  },
  {
    pattern: /^first-entry$/,
    name: () => 'First entry',
    description: () => 'Logged your first entry.',
  },
  {
    pattern: /^month-logged$/,
    name: () => 'Every day counts',
    description: () => 'Logged something every day of a month.',
  },
  {
    pattern: /^under-budget-(\d{4}-\d{2})$/,
    name: (m) => `Under budget · ${monthText(m[1] as string)}`,
    description: () => 'Every budget stayed within its limit for the month.',
  },
  {
    pattern: /^under-budget-3-(\d+)-(\d{4}-\d{2})$/,
    name: (m, n) => `3 months on budget · ${n.categories?.get(Number(m[1])) ?? 'a category'}`,
    description: (m) => `Stayed within the limit three months running, through ${monthText(m[2] as string)}.`,
  },
  {
    pattern: /^no-spend-(\d+)-(\d{4}-\d{2})$/,
    name: (m) => `${m[1]} no-spend days · ${monthText(m[2] as string)}`,
    description: (m) => `${m[1]} days without spending in one month.`,
  },
  {
    pattern: /^goal-(\d+)-(\d+)$/,
    milestone: true,
    name: (m, n) => `${n.goals?.get(Number(m[1])) || 'Savings goal'} · ${m[2] === '100' ? 'reached' : `${m[2]}%`}`,
    description: (m) => (m[2] === '100' ? 'You reached your savings goal.' : `${m[2]}% of the way to your savings goal.`),
  },
  {
    pattern: /^challenge-(\d+)$/,
    name: (m, n) => `Won: ${n.challenges?.get(Number(m[1])) ?? 'a weekly challenge'}`,
    description: () => 'You won a weekly challenge.',
  },
  {
    pattern: /^hh-(\d+)-(\d+)$/,
    milestone: true,
    name: (m, n) => `${n.household?.get(Number(m[1])) ?? 'Shared goal'} · ${m[2] === '100' ? 'reached' : `${m[2]}%`}`,
    description: (m) => (m[2] === '100' ? 'Together you reached the shared goal.' : `Together you're ${m[2]}% of the way to the shared goal.`),
  },
];

/** Name and description of a badge code (null for a code this version doesn't know). */
export function badgeInfo(code: string, names: BadgeNames = {}): BadgeInfo | null {
  for (const b of BADGES) {
    const m = b.pattern.exec(code);
    if (m) return { code, name: b.name(m, names), description: b.description(m, names), milestone: b.milestone === true };
  }
  return null;
}

export const isMilestone = (code: string): boolean => /^(goal|hh)-\d+-\d+$/.test(code);

/** A milestone code split up: 'goal-12-50' → { group: 'goal-12', step: 50 } (null otherwise). */
export function milestoneOf(code: string): { group: string; step: number } | null {
  const m = /^((?:goal|hh)-\d+)-(\d+)$/.exec(code);
  return m ? { group: m[1] as string, step: Number(m[2]) } : null;
}

/** Milestone codes by goal, steps in number order (25, 50, 75, 100 — never '100' before '25'). */
export function sortMilestones(codes: string[]): string[] {
  const key = (c: string): [string, number] => {
    const m = milestoneOf(c);
    return m ? [m.group, m.step] : [c, 0];
  };
  return [...codes].sort((a, b) => {
    const [ga, sa] = key(a);
    const [gb, sb] = key(b);
    return ga === gb ? sa - sb : ga < gb ? -1 : 1;
  });
}

/** What the repo knows that badges are worked out from. */
export interface BadgeFacts {
  today: string;
  /** Every activity date (any order). */
  activity: Iterable<string>;
  /** At least one entry of any kind. */
  hasEntry: boolean;
  /** Dates with spending (repeating entries included), from the first activity month on. */
  spentDates: Iterable<string>;
  /** Past months with a limit in force per category (carried forward too): limitCents is what was
   * available that month (limit + rollover), with what was spent. */
  budgets: Array<{ month: Month; categoryId: number; limitCents: number; spentCents: number }>;
  /** Save goals: progress 0–1. */
  goals: Array<{ id: number; pct: number }>;
  /** Shared goals the person is in: progress 0–1. */
  household: Array<{ id: number; pct: number }>;
}

const steps = (prefix: string, id: number, pct: number): string[] =>
  GOAL_STEPS.filter((s) => pct * 100 >= s - 1e-9).map((s) => `${prefix}-${id}-${s}`);

/** Every badge code the facts earn (earned ones included: the repo inserts what's new). */
export function earnedCodes(f: BadgeFacts): string[] {
  const codes: string[] = [];
  const thisMonth = f.today.slice(0, 7);
  const { days, first } = prepare(f.activity, f.today);

  // streaks
  const longest = streakInfo(days, f.today).longest;
  for (const t of STREAK_TARGETS) if (longest >= t) codes.push(`streak-${t}`);

  if (f.hasEntry) codes.push('first-entry');

  // a whole past month logged
  const perMonth = new Map<Month, number>();
  for (const d of days) perMonth.set(d.slice(0, 7), (perMonth.get(d.slice(0, 7)) ?? 0) + 1);
  if ([...perMonth].some(([m, n]) => m < thisMonth && n === daysInMonth(m))) codes.push('month-logged');

  // budgets: past months only
  const byMonth = new Map<Month, Array<{ categoryId: number; ok: boolean }>>();
  for (const b of f.budgets) {
    if (b.month >= thisMonth) continue;
    const list = byMonth.get(b.month) ?? [];
    list.push({ categoryId: b.categoryId, ok: b.spentCents <= b.limitCents });
    byMonth.set(b.month, list);
  }
  for (const [m, list] of byMonth) if (list.length > 0 && list.every((x) => x.ok)) codes.push(`under-budget-${m}`);
  // one category within its limit three months running: a badge per three months in a row
  const perCat = new Map<number, Map<Month, boolean>>();
  for (const [m, list] of byMonth) {
    for (const x of list) {
      const c = perCat.get(x.categoryId) ?? new Map<Month, boolean>();
      c.set(m, x.ok);
      perCat.set(x.categoryId, c);
    }
  }
  for (const [cat, months] of perCat) {
    const sorted = [...months.keys()].sort();
    let run = 0;
    let prev: Month | null = null;
    for (const m of sorted) {
      run = months.get(m) ? (prev !== null && nextMonth(prev) === m ? run + 1 : 1) : 0;
      prev = m;
      if (run > 0 && run % 3 === 0) codes.push(`under-budget-3-${cat}-${m}`);
    }
  }

  // no-spend days: days already over (today can still bring spending)
  if (first !== null) {
    const spent = new Set(f.spentDates);
    const yesterday = shiftDay(f.today, -1);
    for (let m = first.slice(0, 7); m <= thisMonth; m = nextMonth(m)) {
      const n = countNoSpend(m, spent, days, yesterday);
      for (const t of NO_SPEND_TARGETS) if (n >= t) codes.push(`no-spend-${t}-${m}`);
    }
  }

  for (const g of f.goals) codes.push(...steps('goal', g.id, g.pct));
  for (const g of f.household) codes.push(...steps('hh', g.id, g.pct));
  return codes;
}

export interface NextBadge {
  name: string;
  /** "12 of 30 days" */
  progress: string;
}

/** A few badges still to earn, with how far along the person is. */
export function nextBadges(
  f: { today: string; streak: Streak; noSpendThisMonth: number; hasBudgetThisMonth: boolean; goals: Array<{ id: number; name: string; pct: number }> },
  earned: ReadonlySet<string>,
): NextBadge[] {
  const out: NextBadge[] = [];
  const thisMonth = f.today.slice(0, 7);
  if (!earned.has('first-entry')) out.push({ name: 'First entry', progress: 'Log anything to earn it' });
  const streakGoal = STREAK_TARGETS.find((t) => !earned.has(`streak-${t}`));
  if (streakGoal !== undefined) out.push({ name: `${streakGoal}-day streak`, progress: `${Math.min(f.streak.current, streakGoal)} of ${streakGoal} days` });
  const ns = NO_SPEND_TARGETS.find((t) => !earned.has(`no-spend-${t}-${thisMonth}`));
  if (ns !== undefined) out.push({ name: `${ns} no-spend days this month`, progress: `${Math.min(f.noSpendThisMonth, ns)} of ${ns} days` });
  if (f.hasBudgetThisMonth) out.push({ name: `Under budget · ${monthLabel(thisMonth)}`, progress: 'Keep every budget within its limit to the end of the month' });
  if (!earned.has('month-logged')) out.push({ name: 'Every day counts', progress: 'Log something every day of a month' });
  for (const g of f.goals) {
    const step = GOAL_STEPS.find((s) => !earned.has(`goal-${g.id}-${s}`));
    if (step !== undefined) out.push({ name: `${g.name || 'Savings goal'} · ${step === 100 ? 'reached' : `${step}%`}`, progress: `${Math.floor(g.pct * 100)}% saved so far` });
  }
  return out;
}

// ---------- monthly recap ----------

export interface RecapMath {
  /** Saved ÷ income, whole percent; null without income. */
  savingsRatePct: number | null;
  /** Spent minus the month before (positive = spent more). */
  vsPrevCents: number;
  /** That difference as a whole percent of the month before; null when nothing was spent then. */
  vsPrevPct: number | null;
}

export function recapMath(r: { incomeCents: number; spentCents: number; savedCents: number; prevSpentCents: number }): RecapMath {
  const vsPrevCents = r.spentCents - r.prevSpentCents;
  return {
    savingsRatePct: r.incomeCents > 0 ? Math.round((r.savedCents / r.incomeCents) * 100) : null,
    vsPrevCents,
    vsPrevPct: r.prevSpentCents > 0 ? Math.round((vsPrevCents / r.prevSpentCents) * 100) : null,
  };
}

/** The recap month for ?month=: a past month as asked, otherwise last month. */
export function recapMonthOr(v: unknown, today: string): Month {
  const last = prevMonth(today.slice(0, 7));
  return typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) && v <= last && v >= '1970-01' ? v : last;
}

/** On days 1–7 of a month, last month's recap is offered on Home (null otherwise). */
export function recapBannerMonth(today: string): Month | null {
  return Number(today.slice(8, 10)) <= 7 ? prevMonth(today.slice(0, 7)) : null;
}


// ---------- weekly challenges ----------
//
// A week runs Monday to Sunday in the person's time zone. A challenge started mid-week still ends
// on Sunday and counts from the day it was started; its day targets can't be more than the days
// left. 'no_category' and 'under_amount' show as missed as soon as they're broken; every
// challenge is decided (won or lost) once its Sunday is over.

export const CHALLENGE_KINDS = ['no_category', 'under_amount', 'no_spend_days', 'log_every_day'] as const;
export type ChallengeKind = (typeof CHALLENGE_KINDS)[number];
export const MAX_ACTIVE_CHALLENGES = 3;

/** Days from Monday: Monday 0 … Sunday 6. */
const fromMonday = (date: string): number => (weekdayOf(date) + 6) % 7;

/** The Monday of the week `date` is in. */
export const weekStartOf = (date: string): string => shiftDay(date, -fromMonday(date));

/** The Sunday of the week that starts on `weekStart`. */
export const weekEndOf = (weekStart: string): string => shiftDay(weekStart, 6);

/** Days from `date` to that week's Sunday, both counted (Monday 7 … Sunday 1). */
export const daysLeftInWeek = (date: string): number => 7 - fromMonday(date);

export interface ChallengeDef {
  kind: ChallengeKind;
  /** no_category / under_amount: in cents for under_amount; days for no_spend_days / log_every_day. */
  target: number | null;
  /** The Monday. */
  weekStart: string;
  /** The day it was started (null = the whole week). */
  startDate: string | null;
}

/** The days a challenge counts: from the day it was started to Sunday. */
export function challengeWindow(c: Pick<ChallengeDef, 'weekStart' | 'startDate'>): { from: string; to: string } {
  const to = weekEndOf(c.weekStart);
  const from = c.startDate !== null && c.startDate > c.weekStart && c.startDate <= to ? c.startDate : c.weekStart;
  return { from, to };
}

/** Days from `from` to `to`, both counted (0 when `to` is before `from`). */
function daysFromTo(from: string, to: string): number {
  if (to < from) return 0;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/**
 * Can a challenge of `kind` with `target` start on `today`? Day targets: 1 up to the days left
 * this week (today and Sunday included). Amounts: 1 cent to 100,000.00.
 */
export function challengeTargetOk(kind: ChallengeKind, target: number | null, today: string): boolean {
  const left = daysLeftInWeek(today);
  switch (kind) {
    case 'no_category':
      return target === null;
    case 'under_amount':
      return target !== null && Number.isInteger(target) && target >= 1 && target <= 10_000_000;
    case 'no_spend_days':
      return target !== null && Number.isInteger(target) && target >= 1 && target <= left;
    case 'log_every_day':
      return target === null || (Number.isInteger(target) && target >= 1 && target <= left);
  }
}

/** What the repo knows about a challenge's days (only days from its start to min(Sunday, today)). */
export interface ChallengeFacts {
  /** Spent in the challenge's category (no_category / under_amount). */
  categorySpentCents: number;
  /** Dates with any spending. */
  spentDates: ReadonlySet<string>;
  /** Activity dates (see the top of this file). */
  activity: ReadonlySet<string>;
}

/**
 * - on_track: still going and not broken;
 * - missed: broken before Sunday (no_category, under_amount) — it ends as lost;
 * - won / lost: Sunday is over.
 */
export type ChallengeState = 'on_track' | 'missed' | 'won' | 'lost';

export interface ChallengeProgress {
  state: ChallengeState;
  /** no_category: clear days so far; under_amount: cents spent; no_spend_days / log_every_day: days. */
  done: number;
  /** no_category / log_every_day: days in the window; under_amount: the limit; no_spend_days: the target. */
  goal: number;
  /** Days still to come after today (0 once Sunday has started). */
  daysAfterToday: number;
}

export function challengeProgress(c: ChallengeDef, f: ChallengeFacts, today: string): ChallengeProgress {
  const { from, to } = challengeWindow(c);
  const ended = today > to;
  const last = ended ? to : today;
  const windowDays = daysFromTo(from, to);
  const daysAfterToday = ended ? 0 : daysFromTo(today < from ? from : shiftDay(today, 1), to);
  const countDays = (ok: (d: string) => boolean): number => {
    let n = 0;
    for (let d = from; d <= last; d = nextDay(d)) if (ok(d)) n += 1;
    return n;
  };
  let done: number;
  let goal: number;
  let ok: boolean;
  let broken = false;
  switch (c.kind) {
    case 'no_category':
      goal = windowDays;
      broken = f.categorySpentCents > 0;
      done = broken ? 0 : daysFromTo(from, last);
      ok = !broken;
      break;
    case 'under_amount':
      goal = c.target ?? 0;
      done = f.categorySpentCents;
      broken = done > goal;
      ok = !broken;
      break;
    case 'no_spend_days':
      goal = c.target ?? 0;
      done = countDays((d) => f.activity.has(d) && !f.spentDates.has(d));
      ok = done >= goal;
      break;
    case 'log_every_day':
      goal = Math.min(c.target ?? windowDays, windowDays);
      done = countDays((d) => f.activity.has(d));
      ok = done >= goal;
      break;
  }
  const state: ChallengeState = ended ? (ok ? 'won' : 'lost') : broken ? 'missed' : 'on_track';
  return { state, done, goal, daysAfterToday };
}

/**
 * The challenge as a sentence: "No Eating out this week", "Groceries under $100.00 this week",
 * "3 no-spend days this week", "Log something every day this week". Without `money` the amount
 * is left out (badge names and pushes never show amounts).
 */
export function challengeTitle(
  c: { kind: ChallengeKind; categoryName: string | null; target: number | null },
  money?: (cents: number) => string,
): string {
  const cat = c.categoryName ?? 'a category';
  switch (c.kind) {
    case 'no_category':
      return `No ${cat} this week`;
    case 'under_amount':
      return money ? `${cat} under ${money(c.target ?? 0)} this week` : `${cat} under the limit this week`;
    case 'no_spend_days':
      return `${c.target ?? 0} no-spend ${c.target === 1 ? 'day' : 'days'} this week`;
    case 'log_every_day':
      return 'Log something every day this week';
  }
}

/** "Starts Mon, Dec 21 · ends Sun, Dec 27"-style range for a challenge's days. */
export const challengeDays = (c: Pick<ChallengeDef, 'weekStart' | 'startDate'>): string => {
  const { from, to } = challengeWindow(c);
  return `${shortDate(from)} – ${shortDate(to)}`;
};

// ---------- year in review ----------

export interface YearMonth {
  month: Month;
  incomeCents: number;
  spentCents: number;
  /** Added to savings/investments minus taken out. */
  savedCents: number;
  /** Spending and income entries. */
  entries: number;
}

export interface YearMath {
  incomeCents: number;
  spentCents: number;
  savedCents: number;
  /** Saved ÷ income, whole percent; null without income. */
  savingsRatePct: number | null;
  /** Most left over (income − spent) among months with entries; the earliest on a tie. */
  best: { month: Month; leftCents: number } | null;
  /** Least left over; null when fewer than two months have entries. */
  toughest: { month: Month; leftCents: number } | null;
  entries: number;
}

export function yearMath(months: readonly YearMonth[]): YearMath {
  let incomeCents = 0;
  let spentCents = 0;
  let savedCents = 0;
  let entries = 0;
  let best: YearMath['best'] = null;
  let toughest: YearMath['toughest'] = null;
  let withData = 0;
  for (const m of [...months].sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0))) {
    incomeCents += m.incomeCents;
    spentCents += m.spentCents;
    savedCents += m.savedCents;
    entries += m.entries;
    if (m.entries === 0) continue;
    withData += 1;
    const leftCents = m.incomeCents - m.spentCents;
    if (!best || leftCents > best.leftCents) best = { month: m.month, leftCents };
    if (!toughest || leftCents < toughest.leftCents) toughest = { month: m.month, leftCents };
  }
  return {
    incomeCents,
    spentCents,
    savedCents,
    savingsRatePct: incomeCents > 0 ? Math.round((savedCents / incomeCents) * 100) : null,
    best,
    toughest: withData >= 2 ? toughest : null,
    entries,
  };
}

/** No-spend days from Jan 1 of `year` to `until` (inclusive, capped at Dec 31). */
export function noSpendInYear(year: number, spentDates: ReadonlySet<string>, activity: ReadonlySet<string>, until: string): number {
  let n = 0;
  for (let m = 1; m <= 12; m++) {
    const month = `${year}-${String(m).padStart(2, '0')}`;
    if (`${month}-01` > until) break;
    n += countNoSpend(month, spentDates, activity, until);
  }
  return n;
}

const yearOf = (today: string): number => Number(today.slice(0, 4));

/** The latest year with a review: this year from Dec 1 ("so far"), otherwise last year. */
export const latestReviewYear = (today: string): number => (today.slice(5, 7) === '12' ? yearOf(today) : yearOf(today) - 1);

/** The year for ?year=: a whole number from 1970 to the latest one; otherwise the latest. */
export function reviewYearOr(v: unknown, today: string): number {
  const latest = latestReviewYear(today);
  if (typeof v !== 'string' || !/^\d{4}$/.test(v)) return latest;
  const y = Number(v);
  return y >= 1970 && y <= latest ? y : latest;
}

/** Home offers the year in review from Dec 26 to Jan 31: the year ending, then the year just ended. */
export function yearBannerYear(today: string): number | null {
  const md = today.slice(5);
  if (md >= '12-26') return yearOf(today);
  if (md.startsWith('01-')) return yearOf(today) - 1;
  return null;
}
