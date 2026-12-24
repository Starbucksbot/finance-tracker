/**
 * The data layer's entry point. All SQL lives in the modules under src/db/, one per part of a
 * person's data; this file puts a person's repo together from them and re-exports everything,
 * so callers import from here only.
 *
 * - common.ts      entry kinds, shared SQL fragments (what counts as spending, balances)
 * - categories.ts  categories and the starter set
 * - budgets.ts     standing limits, rollover, the Home daily amount
 * - entries.ts     spending, income, refunds, splits, search, totals, export rows, year in review
 * - accounts.ts    money accounts (savings, investments, cards, loans), interest, goals
 * - recurring.ts   repeating rules
 * - habits.ts      activity, check-ins, badges, weekly challenges, the streak board
 * - imports.ts     bank CSV import
 * - notify.ts      push devices and choices, and the notifier's cross-person repo
 * - users.ts       accounts and sessions (createAuthRepo)
 * - household.ts   shared household goals (createHouseholdRepo)
 */
import type { Db } from './index.js';
import { moneyMethods } from './accounts.js';
import { budgetMethods } from './budgets.js';
import { categoryMethods } from './categories.js';
import { entryMethods } from './entries.js';
import { habitMethods } from './habits.js';
import { importMethods } from './imports.js';
import { pushMethods } from './notify.js';
import { recurringMethods } from './recurring.js';

export type { EntryKind, Kind } from './common.js';
export * from './categories.js';
export * from './budgets.js';
export * from './entries.js';
export * from './accounts.js';
export * from './recurring.js';
export * from './habits.js';
export * from './imports.js';
export * from './notify.js';
export * from './users.js';
export * from './household.js';

/**
 * Everything one person sees: their categories, entries, budgets, money, habits and settings.
 * Every query is limited to `userId`, so one account can never read or change another's data.
 * `userId` may be a function (read per call) so the app can hand out one repo bound to
 * "whoever is signed in".
 *
 * Catch-up work: repeating entries are posted once per request, before any route runs
 * (app.ts → runRecurring → postRecurring). Interest (accrueInterest) and weekly challenges
 * (settleChallenges) are still brought up to date inside the methods that read them, on
 * purpose: both are idempotent, and both depend on *when* they run relative to back-dated
 * changes (a challenge week is decided from what was entered by then; interest is redone only
 * by the writes that call redoInterest). Running them at request start instead would decide
 * them earlier than today, and the notifier and tests call these methods with their own
 * `today` outside any request. See accounts.ts and habits.ts.
 */
export function createRepo(db: Db, userId: number | (() => number)) {
  const uid = typeof userId === 'number' ? (): number => userId : userId;
  const money = moneyMethods(db, uid);
  const budgets = budgetMethods(db, uid);
  return {
    ...money,
    ...importMethods(db, uid),
    ...categoryMethods(db, uid, budgets),
    ...entryMethods(db, uid),
    ...budgets,
    ...habitMethods(db, uid, money),
    ...pushMethods(db, uid),
    ...recurringMethods(db, uid, money),
  };
}

export type Repo = ReturnType<typeof createRepo>;
