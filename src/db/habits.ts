/**
 * Habits: activity days, "Nothing spent today" check-ins, badges, weekly challenges, the opt-in
 * streak board. The pure rules live in src/habits.ts; this is their SQL.
 */
import type { Db } from './index.js';
import { isDate, monthEnd, monthStart, prevMonth, shiftDay, type Month } from '../months.js';
import {
  CHALLENGE_KINDS,
  MAX_ACTIVE_CHALLENGES,
  challengeProgress,
  challengeTargetOk,
  challengeTitle,
  challengeWindow,
  daysLeftInWeek,
  earnedCodes,
  isMilestone,
  sortMilestones,
  streakInfo,
  weekEndOf,
  weekStartOf,
  type BadgeFacts,
  type BadgeNames,
  type ChallengeKind,
  type ChallengeProgress,
} from '../habits.js';
import { NET_SPENT, sumOf, type Kind, type Uid } from './common.js';
import { readBudgetMonths } from './budgets.js';
import { createHouseholdRepo } from './household.js';
import { requestScope, type Goal } from './accounts.js';

export type ChallengeStatus = 'active' | 'won' | 'lost' | 'cancelled';

interface ChallengeRow {
  id: number;
  kind: ChallengeKind;
  categoryId: number | null;
  categoryName: string | null;
  /** under_amount: cents; no_spend_days / log_every_day: days. */
  target: number | null;
  /** The Monday. */
  weekStart: string;
  /** The day it was started (null = the whole week). */
  startDate: string | null;
  status: ChallengeStatus;
}

export interface Challenge extends ChallengeRow {
  progress: ChallengeProgress;
}

export type ChallengeResult = { ok: true; id: number } | { ok: false; error: 'invalid' | 'not_found' | 'too_many' | 'duplicate' };

export interface StreakBoardRow {
  /** Display name. */
  name: string;
  current: number;
  longest: number;
  /** The viewer's own row. */
  me: boolean;
}

/**
 * Activity days of one person from `from` to `upTo` (both inclusive), oldest first: days with an
 * entry they made themselves (spending, income, refunds, money added to or taken out of savings;
 * repeating entries and lines from a bank import don't count), and "Nothing spent today" check-ins. Shared by the person's own repo and
 * the streak board (which only ever returns the streak numbers).
 */
function activityDatesOf(db: Db, userId: number, upTo: string, from = '0000-00-00'): string[] {
  return db.prepare(
    `SELECT date FROM entries
     WHERE user_id = ? AND kind IN ('expense','income','refund','deposit','withdrawal') AND recurring_id IS NULL AND imported = 0
       AND date >= ? AND date <= ?
     UNION
     SELECT date FROM checkins WHERE user_id = ? AND date >= ? AND date <= ?
     ORDER BY date`,
  ).pluck().all(userId, from, upTo, userId, from, upTo) as string[];
}

/**
 * Habit methods of a person's repo. `listGoals` (the money part) gives save-goal progress for
 * badges; shared-goal progress comes from the household repo.
 * Weekly challenges are decided lazily (settleChallenges, from the methods that read them), for
 * the same reason interest is: see createRepo in repo.ts.
 */
export function habitMethods(db: Db, uid: Uid, deps: { listGoals: (today: string) => Goal[] }) {
  /** See the repo method of the same name. */
  const activityDates = (upTo: string): string[] => activityDatesOf(db, uid(), upTo);
  const spentDates = (from: string, to: string): string[] =>
    (db.prepare(
      "SELECT DISTINCT date FROM entries WHERE user_id = ? AND kind = 'expense' AND date >= ? AND date <= ? ORDER BY date",
    ).all(uid(), from, to) as Array<{ date: string }>).map((r) => r.date);

  // ---- weekly challenges ----
  const CHALLENGE_SELECT = `
    SELECT ch.id, ch.kind, ch.category_id AS categoryId, c.name AS categoryName, ch.target,
           ch.week_start AS weekStart, ch.start_date AS startDate, ch.status
    FROM challenges ch
    LEFT JOIN categories c ON c.id = ch.category_id AND c.user_id = ch.user_id`;
  /** What a challenge's days hold: from its start to Sunday, nothing after `today`. */
  const challengeFacts = (c: ChallengeRow, today: string): ChallengeProgress => {
    const { from, to } = challengeWindow(c);
    const last = to < today ? to : today;
    const categorySpentCents = c.categoryId === null || last < from ? 0 : Math.max(0, sumOf(db.prepare(
      `SELECT SUM(${NET_SPENT}) AS n FROM entries e
       WHERE e.user_id = ? AND e.kind IN ('expense','refund') AND e.category_id = ? AND e.date >= ? AND e.date <= ?`,
    ).get(uid(), c.categoryId, from, last)));
    return challengeProgress(c, {
      categorySpentCents,
      spentDates: new Set(last < from ? [] : spentDates(from, last)),
      activity: new Set(last < from ? [] : activityDatesOf(db, uid(), last, from)),
    }, today);
  };
  /**
   * Decide every active challenge whose Sunday is before `today`: won or lost. A win earns the
   * badge 'challenge-<id>' (dated that Sunday). Idempotent: a decided challenge is never looked at
   * again. Returns the new badge codes.
   */
  const settleChallenges = (today: string): string[] =>
    db.transaction((): string[] => {
      const due = db.prepare(
        `${CHALLENGE_SELECT} WHERE ch.user_id = ? AND ch.status = 'active' AND date(ch.week_start, '+6 days') < ? ORDER BY ch.id`,
      ).all(uid(), today) as ChallengeRow[];
      const codes: string[] = [];
      for (const c of due) {
        const won = challengeFacts(c, today).state === 'won';
        db.prepare("UPDATE challenges SET status = ? WHERE id = ? AND user_id = ? AND status = 'active'")
          .run(won ? 'won' : 'lost', c.id, uid());
        // earned on its Sunday (the day it was won), so it belongs to that week's year
        if (won && db.prepare('INSERT OR IGNORE INTO badges (user_id, code, earned_on) VALUES (?, ?, ?)')
          .run(uid(), `challenge-${c.id}`, weekEndOf(c.weekStart)).changes > 0) codes.push(`challenge-${c.id}`);
      }
      return codes;
    })();
  const toChallenge = (c: ChallengeRow, today: string): Challenge => ({ ...c, progress: challengeFacts(c, today) });

  const self = {
    // ---- habits: activity, check-ins, badges ----
    /**
     * Activity days up to `upTo` (inclusive), oldest first: days with an entry the person made
     * themselves (spending, income, refunds, money added to or taken out of savings; repeating
     * entries and imported bank lines don't count), and "Nothing spent today" check-ins.
     */
    activityDates: (upTo: string): string[] => activityDates(upTo),

    /** Is `date` an activity day? */
    isActivityDay(date: string): boolean {
      return db.prepare(
        `SELECT EXISTS (SELECT 1 FROM entries
                        WHERE user_id = ? AND date = ? AND kind IN ('expense','income','refund','deposit','withdrawal')
                          AND recurring_id IS NULL AND imported = 0)
             OR EXISTS (SELECT 1 FROM checkins WHERE user_id = ? AND date = ?) AS yes`,
      ).pluck().get(uid(), date, uid(), date) === 1;
    },

    /** Dates with spending (repeating entries too) from `from` up to `to` (both inclusive). */
    spentDates: (from: string, to: string): string[] => spentDates(from, to),

    /** "Nothing spent today". True if it's new (a second one the same day changes nothing). */
    checkIn(date: string): boolean {
      if (!isDate(date)) return false;
      return db.prepare('INSERT OR IGNORE INTO checkins (user_id, date) VALUES (?, ?)').run(uid(), date).changes > 0;
    },

    /** Added to savings/investments minus taken out, in `month`. */
    savedInMonth(month: Month): number {
      return sumOf(db.prepare(
        `SELECT SUM(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS n FROM entries
         WHERE user_id = ? AND kind IN ('deposit','withdrawal') AND date >= ? AND date < ?`,
      ).get(uid(), monthStart(month), monthEnd(month)));
    },

    /** Earned badges, newest first. */
    listBadges(): Array<{ code: string; earnedOn: string; seen: boolean }> {
      return (db.prepare(
        'SELECT code, earned_on AS earnedOn, seen FROM badges WHERE user_id = ? ORDER BY earned_on DESC, code',
      ).all(uid()) as Array<{ code: string; earnedOn: string; seen: number }>).map((b) => ({ ...b, seen: b.seen === 1 }));
    },

    /** Names that badge codes refer to: this person's goals and categories, and shared goals they're in. */
    badgeNames(): BadgeNames {
      const pairs = (sql: string): Map<number, string> =>
        new Map((db.prepare(sql).all(uid()) as Array<{ id: number; name: string }>).map((r) => [r.id, r.name]));
      return {
        goals: pairs('SELECT id, name FROM goals WHERE user_id = ?'),
        categories: pairs('SELECT id, name FROM categories WHERE user_id = ?'),
        household: pairs(
          `SELECT g.id, g.name FROM household_goals g
           JOIN household_members m ON m.goal_id = g.id WHERE m.user_id = ?`,
        ),
        challenges: new Map((db.prepare(`${CHALLENGE_SELECT} WHERE ch.user_id = ?`).all(uid()) as ChallengeRow[])
          .map((c) => [c.id, challengeTitle(c)])),
      };
    },

    /**
     * Stores every badge the person has earned and doesn't have yet (earned on `today`). Never
     * removes one. Safe to call any number of times. Returns the codes that are new.
     */
    checkBadges(today: string): string[] {
      const thisMonth = today.slice(0, 7);
      const activity = activityDates(today);
      const first = activity[0];
      const hasEntry = db.prepare('SELECT EXISTS (SELECT 1 FROM entries WHERE user_id = ?)').pluck().get(uid()) === 1;
      // every past month with a limit in force (carried forward too), measured against what was available
      const firstBudget = db.prepare(
        `SELECT MIN(b.month) FROM budgets b JOIN categories c ON c.id = b.category_id
         WHERE c.user_id = ? AND c.kind = 'expense'`,
      ).pluck().get(uid()) as Month | null;
      const budgets: BadgeFacts['budgets'] = [];
      if (firstBudget !== null && firstBudget < thisMonth) {
        for (const [categoryId, b] of readBudgetMonths(db, uid(), firstBudget, prevMonth(thisMonth))) {
          for (const m of b.months) {
            if (m.availableCents !== null) budgets.push({ month: m.month, categoryId, limitCents: m.availableCents, spentCents: m.spentCents });
          }
        }
      }
      const goals = deps.listGoals(today)
        .filter((g) => g.kind === 'save')
        .map((g) => ({ id: g.id, pct: g.progress.pct }));
      // shared goals the person is in: the same total everyone sees (createHouseholdRepo)
      const household = createHouseholdRepo(db).progressFor(uid(), today);
      const codes = earnedCodes({
        today,
        activity,
        hasEntry,
        spentDates: first ? spentDates(`${first.slice(0, 7)}-01`, today) : [],
        budgets,
        goals,
        household,
      });
      const ins = db.prepare('INSERT OR IGNORE INTO badges (user_id, code, earned_on) VALUES (?, ?, ?)');
      const won = settleChallenges(today);
      return [...db.transaction(() => codes.filter((c) => ins.run(uid(), c, today).changes > 0))(), ...won];
    },

    /**
     * Decide the challenges whose week is over (cheap: only active ones are looked at). Pages that
     * list badges or wins call it first, since they no longer run checkBadges. New badge codes.
     */
    settleChallenges(today: string): string[] {
      return settleChallenges(today);
    },

    /**
     * Before a page shows celebrations: on a write request (or outside a request: tools, tests)
     * bring badges up to date, once per request. A page view checks nothing: every save brings
     * them up to date right after it answers (app.ts) and the notifier tick catches the ones a
     * date earns (a month over, interest on the 1st), so a page view only reads.
     */
    badgesBeforeCelebrating(today: string): void {
      const scope = requestScope(uid);
      if (scope?.reads) return; // a page view
      if (scope?.badgesChecked) return;
      self.checkBadges(today);
      if (scope) scope.badgesChecked = true;
    },

    /** Goal milestones (own and shared) not celebrated yet; they're marked seen as they're returned. */
    takeMilestones(): string[] {
      return db.transaction(() => {
        const rows = db.prepare(
          "SELECT code, earned_on AS earnedOn FROM badges WHERE user_id = ? AND seen = 0 AND (code GLOB 'goal-*' OR code GLOB 'hh-*')",
        ).all(uid()) as Array<{ code: string; earnedOn: string }>;
        // oldest day first; within a day, by goal and then step in number order
        const days = [...new Set(rows.map((r) => r.earnedOn))].sort();
        const codes = days.flatMap((d) => sortMilestones(rows.filter((r) => r.earnedOn === d).map((r) => r.code))).filter(isMilestone);
        const mark = db.prepare('UPDATE badges SET seen = 1 WHERE user_id = ? AND code = ?');
        for (const c of codes) mark.run(uid(), c);
        return codes;
      })();
    },

    /** Has `key` been noted for this person (a recap opened…)? */
    hasMark(key: string): boolean {
      return db.prepare('SELECT EXISTS (SELECT 1 FROM notify_log WHERE user_id = ? AND key = ?)').pluck().get(uid(), key) === 1;
    },

    /** Note `key` once for this person. True if it's new. */
    mark(key: string): boolean {
      return db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (?, ?)').run(uid(), key).changes > 0;
    },

    // ---- weekly challenges ----
    /**
     * Start a challenge this week (the week of `today`), counting from `today`. Challenges whose
     * week is over are decided first, so they don't hold a place. 'log_every_day' always covers
     * every day left this week. At most MAX_ACTIVE_CHALLENGES active; the same challenge can't
     * run twice in one week.
     */
    createChallenge(input: { kind: ChallengeKind; categoryId: number | null; target: number | null }, today: string): ChallengeResult {
      if (!isDate(today) || !(CHALLENGE_KINDS as readonly string[]).includes(input.kind)) return { ok: false, error: 'invalid' };
      const needsCategory = input.kind === 'no_category' || input.kind === 'under_amount';
      if (needsCategory !== (input.categoryId !== null)) return { ok: false, error: 'invalid' };
      const target = input.kind === 'log_every_day' ? daysLeftInWeek(today) : input.target;
      if (!challengeTargetOk(input.kind, target, today)) return { ok: false, error: 'invalid' };
      const weekStart = weekStartOf(today);
      return db.transaction((): ChallengeResult => {
        settleChallenges(today);
        if (input.categoryId !== null) {
          const c = db.prepare('SELECT kind, archived FROM categories WHERE id = ? AND user_id = ?')
            .get(input.categoryId, uid()) as { kind: Kind; archived: number } | undefined;
          if (!c || c.kind !== 'expense' || c.archived === 1) return { ok: false, error: 'not_found' };
        }
        const active = db.prepare("SELECT COUNT(*) FROM challenges WHERE user_id = ? AND status = 'active'").pluck().get(uid()) as number;
        if (active >= MAX_ACTIVE_CHALLENGES) return { ok: false, error: 'too_many' };
        const same = db.prepare(
          `SELECT EXISTS (SELECT 1 FROM challenges WHERE user_id = ? AND status = 'active' AND kind = ?
                          AND category_id IS ? AND week_start = ?)`,
        ).pluck().get(uid(), input.kind, input.categoryId, weekStart) === 1;
        if (same) return { ok: false, error: 'duplicate' };
        const info = db.prepare(
          'INSERT INTO challenges (user_id, kind, category_id, target, week_start, start_date) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(uid(), input.kind, input.categoryId, target, weekStart, today);
        return { ok: true, id: Number(info.lastInsertRowid) };
      })();
    },

    /** Stop an active challenge (it's kept as cancelled; no badge). False if it isn't this person's active one. */
    cancelChallenge(id: number): boolean {
      return db.prepare("UPDATE challenges SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'active'")
        .run(id, uid()).changes > 0;
    },

    /** This person's challenge, with its progress as of `today`. */
    getChallenge(id: number, today: string): Challenge | undefined {
      const c = db.prepare(`${CHALLENGE_SELECT} WHERE ch.id = ? AND ch.user_id = ?`).get(id, uid()) as ChallengeRow | undefined;
      return c && toChallenge(c, today);
    },

    /**
     * Active challenges (oldest first) and the ones decided last week, with their progress as
     * of `today`. Finished weeks are decided first.
     */
    weekChallenges(today: string): { active: Challenge[]; lastWeek: Challenge[] } {
      settleChallenges(today);
      const rows = db.prepare(
        `${CHALLENGE_SELECT} WHERE ch.user_id = ? AND (ch.status = 'active' OR (ch.status IN ('won','lost') AND ch.week_start = ?))
         ORDER BY ch.id`,
      ).all(uid(), weekStartOf(shiftDay(today, -7))) as ChallengeRow[];
      const all = rows.map((c) => toChallenge(c, today));
      return { active: all.filter((c) => c.status === 'active'), lastWeek: all.filter((c) => c.status !== 'active') };
    },

    /** Challenges won whose week ended from `from` to `to` (dates, inclusive). */
    challengesWonBetween(from: string, to: string): number {
      return db.prepare(
        `SELECT COUNT(*) FROM challenges WHERE user_id = ? AND status = 'won'
         AND date(week_start, '+6 days') >= ? AND date(week_start, '+6 days') <= ?`,
      ).pluck().get(uid(), from, to) as number;
    },

    // ---- streak board (opt-in) ----
    /** Does this person show their streak on the household board? */
    sharesStreak(): boolean {
      return db.prepare('SELECT share_streak FROM users WHERE id = ?').pluck().get(uid()) === 1;
    },

    setShareStreak(on: boolean): void {
      db.prepare('UPDATE users SET share_streak = ? WHERE id = ?').run(on ? 1 : 0, uid());
    },
  };
  return self;
}

/**
 * The household streak board: the one read across people for habits, and it returns only display
 * names and streak numbers (current and longest, each worked out in that person's own time zone)
 * of the people who chose to show theirs — no dates, amounts or categories. Someone who hasn't
 * opted in themselves gets an empty board.
 */
export function createStreakBoardRepo(db: Db) {
  return {
    /** `todayFor(timeZone)`: that person's today ('YYYY-MM-DD'); null = the server's zone. */
    board(viewerId: number, todayFor: (timeZone: string | null) => string): StreakBoardRow[] {
      const viewerShares = db.prepare('SELECT share_streak FROM users WHERE id = ?').pluck().get(viewerId) === 1;
      if (!viewerShares) return [];
      const people = db.prepare(
        'SELECT id, display_name AS name, time_zone AS timeZone FROM users WHERE share_streak = 1 ORDER BY id',
      ).all() as Array<{ id: number; name: string; timeZone: string | null }>;
      return people
        .map((p): StreakBoardRow => {
          const today = todayFor(p.timeZone);
          const s = streakInfo(activityDatesOf(db, p.id, today), today);
          return { name: p.name, current: s.current, longest: s.longest, me: p.id === viewerId };
        })
        .sort((a, b) => b.current - a.current || b.longest - a.longest || a.name.localeCompare(b.name));
    },
  };
}

export type StreakBoardRepo = ReturnType<typeof createStreakBoardRepo>;
