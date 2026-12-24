// Push notification scheduler (like backup.ts: clock, timer and sender are injectable).
//
// Every tick (5 min), for every person, in their own time zone: post repeating entries that came
// due and bring badges up to date. Then, for people with at least one subscribed device, send
// what's due — each push at most once, deduped through notify_log:
//   - daily reminder at their chosen hour, only if today has no activity yet;
//   - budget alert when a category first reaches 80 % / 100 % of this month's limit;
//   - newly earned goal / shared-goal milestones, streak badges and weekly challenges won;
//   - "your recap is ready" on the 1st from 09:00, and "your year in review is ready" on Jan 1;
//   - (opt-in) a digest of the repeating entries posted today;
//   - a card or loan payment due tomorrow / today, while nothing was paid to it that month.
// Nothing found by the tick buzzes the phone overnight: budget alerts, milestones and the digest
// wait until WAKE_HOUR local (repeating entries and interest are posted just after midnight).
// A push that reached no device because every one failed is tried again on the next tick.
// Lock-screen text never shows balances or amounts, except the person's own opt-in digest.
import type { Db } from './db/index.js';
import { createNotifyRepo, createRepo, isDebt, type NotifyPerson, type NotifyRepo, type PushTarget, type Repo } from './db/repo.js';
import { IMPORT_TTL_MS } from './routes/import.js';
import { badgeInfo, milestoneOf, streakInfo } from './habits.js';
import { formatCents } from './money.js';
import { dueState } from './plan.js';
import { hourIn, monthName, monthStart, prevMonth, shiftDay, sqlTime, todayIn } from './months.js';
import { runRecurring } from './recurring.js';
import {
  generateVapidKeys,
  sendPush,
  vapidKeysValid,
  type PushResult,
  type PushSubscription,
  type SendOptions,
  type Vapid,
  type VapidKeys,
} from './webpush.js';

export const TICK_MS = 5 * 60 * 1000;
/** notify_log rows older than this are pruned. */
export const LOG_KEEP_DAYS = 120;
/** "Recap ready" goes out on the 1st from this local hour. */
export const RECAP_HOUR = 9;
/** Pushes the tick finds on its own (not the person's chosen reminder) wait until this local hour. */
export const WAKE_HOUR = 8;

/** What the service worker shows. */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

export type SendFn = (sub: PushSubscription, payload: PushPayload, opts: SendOptions) => Promise<PushResult>;

export interface NotifierOptions {
  db: Db;
  /** Server defaults for people who never picked their own. */
  config: { TZ: string; CURRENCY: string };
  log?: (msg: string) => void;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  send?: SendFn;
  intervalMs?: number;
}

export interface Notifier {
  /** The VAPID public key (base64url) browsers subscribe with; generated on first use. */
  publicKey(): string;
  /** Record the app's https origin (VAPID `sub`) the first time someone subscribes. */
  recordOrigin(origin: string): void;
  /** One pass over everyone. Never throws. */
  tick(): Promise<void>;
  /** Right after an entry is saved: that person's budget alerts, without waiting for the tick. */
  entrySaved(userId: number): void;
  /** "Notifications are on" to the person's own devices. */
  sendTest(userId: number): Promise<{ sent: number; failed: number }>;
  /** Resolves when nothing started by entrySaved/tick is still running (for tests and shutdown). */
  idle(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

interface Message {
  key: string;
  payload: PushPayload;
  /** Keys claimed together with `key` without sending (a jump straight to 100 % covers 80 %). */
  alsoClaim?: string[];
  ttl: number;
  urgency?: SendOptions['urgency'];
}

const KEY_PUBLIC = 'vapid_public';
const KEY_PRIVATE = 'vapid_private';
const KEY_SUBJECT = 'vapid_subject';
const ORIGIN_RE = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;
const HOUR_S = 3600;

/** 'YYYY-MM-DD HH:MM:SS' (UTC), the format SQLite's datetime() uses. */

const tagOf = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60);

export function createNotifier(opts: NotifierOptions): Notifier {
  const { db, config } = opts;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const send: SendFn = opts.send ?? ((sub, payload, o) => sendPush(sub, payload, o));
  const intervalMs = opts.intervalMs ?? TICK_MS;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref();
      return t;
    });
  const clearTimer = opts.clearTimer ?? ((h: unknown): void => clearTimeout(h as NodeJS.Timeout));
  const notify: NotifyRepo = createNotifyRepo(db);

  let keys: VapidKeys | undefined;
  const vapidKeys = (): VapidKeys => {
    if (keys) return keys;
    const fresh = generateVapidKeys();
    const stored = notify.initServerValues({ [KEY_PUBLIC]: fresh.publicKey, [KEY_PRIVATE]: fresh.privateKey });
    const pair = { publicKey: stored[KEY_PUBLIC] ?? '', privateKey: stored[KEY_PRIVATE] ?? '' };
    if (!vapidKeysValid(pair)) throw new Error('stored VAPID keys are not valid');
    keys = pair;
    return pair;
  };
  /** Keys plus the https origin, or null before anyone subscribed over https. */
  const vapid = (): Vapid | null => {
    const subject = notify.serverValue(KEY_SUBJECT);
    return subject ? { ...vapidKeys(), subject } : null;
  };

  // ---- sending ----

  async function deliver(userId: number, msg: Pick<Message, 'payload' | 'ttl' | 'urgency'>, v: Vapid): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;
    for (const sub of notify.subscriptions(userId)) {
      let result: PushResult;
      try {
        result = await send(toSubscription(sub), msg.payload, {
          vapid: v,
          ttl: msg.ttl,
          urgency: msg.urgency ?? 'normal',
          log,
          now,
        });
      } catch (err) {
        log(`push: send threw for user ${userId}: ${err instanceof Error ? err.message : String(err)}`);
        result = 'error';
      }
      if (result === 'ok') {
        sent++;
        notify.pushDelivered(sub.id, sqlTime(now()));
      } else if (result === 'gone') {
        notify.removeSubscription(sub.id);
        log(`push: subscription ${sub.id} of user ${userId} is gone, removed`);
      } else {
        failed++;
        if (notify.pushFailed(sub.id, sqlTime(now()))) log(`push: subscription ${sub.id} of user ${userId} kept failing, removed`);
      }
    }
    return { sent, failed };
  }

  /**
   * Claim each message's key, then send it. A key claimed earlier is never sent again — unless
   * the send reached no device and at least one failed (push service down, timeout): then the
   * claim is given back so the next tick tries again. That stops once a device takes it, or once
   * failing devices are dropped (NotifyRepo.pushFailed).
   */
  async function sendAll(userId: number, messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    const v = vapid();
    if (!v) return; // no one has subscribed over https yet: nothing could be delivered
    for (const m of messages) {
      const at = sqlTime(now());
      if (!notify.claim(userId, m.key, at)) continue;
      const claimed = [m.key, ...(m.alsoClaim ?? []).filter((k) => notify.claim(userId, k, at))];
      const r = await deliver(userId, m, v);
      if (r.sent === 0 && r.failed > 0) notify.release(userId, claimed);
    }
  }

  // ---- what's due for one person ----

  const zoneOf = (p: NotifyPerson): string => p.timeZone ?? config.TZ;

  function budgetMessages(repo: Repo, today: string): Message[] {
    const month = today.slice(0, 7);
    const out: Message[] = [];
    for (const row of repo.budgetProgress(month)) {
      if (row.limitCents === null || row.ratio === null || row.ratio < 0.8) continue;
      const pct = Math.floor(row.ratio * 100);
      const level = row.ratio >= 1 ? 100 : 80;
      const key = `budget:${row.categoryId}:${month}:${level}`;
      out.push({
        key,
        alsoClaim: level === 100 ? [`budget:${row.categoryId}:${month}:80`] : [],
        ttl: 12 * HOUR_S,
        payload: {
          title: level === 100 ? 'Budget used up' : 'Budget alert',
          body: level === 100
            ? `${row.name} is at ${pct}% of this month's budget.`
            : `${row.name} has reached ${pct}% of this month's budget.`,
          url: `/budgets?month=${month}`,
          tag: tagOf(`budget-${row.categoryId}`),
        },
      });
    }
    return out;
  }

  /**
   * New streak badges and goal milestones. Several steps of one goal reached at once (a goal set
   * at 60 %, a big deposit) are one push for the highest step; the lower ones are claimed with it.
   */
  function badgeMessages(repo: Repo, today: string): Message[] {
    const since = shiftDay(today, -1);
    const fresh = repo.listBadges().filter((b) => b.earnedOn >= since && /^(streak|goal|hh|challenge)-/.test(b.code));
    if (fresh.length === 0) return [];
    const names = repo.badgeNames();
    const top = new Map<string, { code: string; step: number; lower: string[] }>();
    const plain: string[] = [];
    for (const b of fresh) {
      const m = milestoneOf(b.code);
      if (!m) {
        plain.push(b.code);
        continue;
      }
      const cur = top.get(m.group);
      if (!cur) top.set(m.group, { code: b.code, step: m.step, lower: [] });
      else if (m.step > cur.step) top.set(m.group, { code: b.code, step: m.step, lower: [...cur.lower, cur.code] });
      else cur.lower.push(b.code);
    }
    const one = (code: string, alsoClaim: string[], tag: string): Message[] => {
      const info = badgeInfo(code, names);
      if (!info) return [];
      return [{
        key: `badge:${code}`,
        alsoClaim: alsoClaim.map((c) => `badge:${c}`),
        ttl: 24 * HOUR_S,
        payload: {
          title: info.milestone ? `Goal milestone · ${info.name}` : `New badge · ${info.name}`,
          body: info.description,
          url: info.milestone ? '/savings' : '/progress',
          tag: tagOf(tag),
        },
      }];
    };
    return [
      ...plain.flatMap((c) => one(c, [], `badge-${c}`)),
      ...[...top].flatMap(([group, t]) => one(t.code, t.lower, `badge-${group}`)),
    ];
  }

  /**
   * "Payment due tomorrow: Visa" the day before a card's or loan's due day, and "Payment due
   * today: Visa" on it, for the person's own open cards and loans that have a due day and
   * something owed, while no payment covers that due date (dueState in plan.ts: a payment since
   * the due date before it, up to today; the rule the rows and the Bills calendar use). A due day
   * past the month's length falls on its last day. One push per account per due date per kind;
   * no amounts.
   */
  function dueMessages(repo: Repo, today: string): Message[] {
    const tomorrow = shiftDay(today, 1);
    // Same rule as the rows (dueState): a payment since the due date before counts, scheduled
    // ones (dated after today) don't yet.
    const dates = new Map<number, string[]>();
    for (const p of repo.debtPaymentsBetween(monthStart(prevMonth(today.slice(0, 7))), today)) {
      dates.set(p.accountId, [...(dates.get(p.accountId) ?? []), p.date]);
    }
    const out: Message[] = [];
    for (const a of repo.listAccounts(today)) {
      if (!isDebt(a.kind) || a.dueDay === null || a.balanceCents <= 0) continue;
      const st = dueState(today, a.dueDay, dates.get(a.id) ?? [], a.addedOn);
      // Passed unpaid: this month's is late (the row says so); next month's can still be tomorrow.
      const unpaid = st.passed ? st.next : st.paid ? null : st.due;
      for (const [date, when] of [[today, 'today'], [tomorrow, 'tomorrow']] as const) {
        if (date !== unpaid) continue;
        out.push({
          key: `due:${a.id}:${date}:${when === 'today' ? 'on' : 'before'}`,
          ttl: 12 * HOUR_S,
          payload: {
            title: 'Payment reminder',
            body: `Payment due ${when}: ${a.name}`,
            url: '/savings#debts',
            tag: tagOf(`due-${a.id}`),
          },
        });
      }
    }
    return out;
  }

  function messagesFor(p: NotifyPerson, repo: Repo, today: string, hour: number): Message[] {
    const s = p.settings;
    const out: Message[] = [];
    const awake = hour >= WAKE_HOUR;
    if (s.budget && awake) out.push(...budgetMessages(repo, today));
    if (s.goals && awake) out.push(...badgeMessages(repo, today));
    if (s.due && awake) out.push(...dueMessages(repo, today));
    if (s.recap && today.endsWith('-01') && hour >= RECAP_HOUR) {
      const month = prevMonth(today.slice(0, 7));
      if (repo.countEntriesBetween(month, month) > 0) {
        out.push({
          key: `recap:${month}`,
          ttl: 24 * HOUR_S,
          payload: { title: 'Monthly recap', body: `Your ${monthName(month)} recap is ready.`, url: `/recap?month=${month}`, tag: 'recap' },
        });
      }
    }
    if (s.recap && today.endsWith('-01-01') && hour >= RECAP_HOUR) {
      const year = Number(today.slice(0, 4)) - 1;
      if (repo.countEntriesBetween(`${year}-01`, `${year}-12`) > 0) {
        out.push({
          key: `year:${year}`,
          ttl: 24 * HOUR_S,
          payload: { title: 'Year in review', body: `Your ${year} in review is ready.`, url: `/year?year=${year}`, tag: 'year' },
        });
      }
    }
    if (s.remindHour !== null && hour === s.remindHour && !repo.isActivityDay(today)) {
      const streak = streakInfo(repo.activityDates(today), today).current;
      out.push({
        key: `remind:${today}`,
        ttl: 3 * HOUR_S,
        payload: {
          title: 'Daily check-in',
          body: streak > 0
            ? `Keep your ${streak}-day streak — log today or tap Nothing spent.`
            : "Log today's spending.",
          url: '/add',
          tag: 'reminder',
        },
      });
    }
    if (s.recurring && awake) {
      const posted = repo.recurringPostedOn(today);
      if (posted.length > 0) {
        const money = (c: number): string => formatCents(c, p.currency ?? config.CURRENCY);
        const shown = posted.slice(0, 4).map((e) => `${e.name || 'Entry'} ${money(e.amountCents)}`);
        const more = posted.length > shown.length ? ` · +${posted.length - shown.length} more` : '';
        out.push({
          key: `recurring:${today}`,
          ttl: 24 * HOUR_S,
          urgency: 'low',
          payload: {
            title: posted.length === 1 ? 'Repeating entry added' : `${posted.length} repeating entries added`,
            body: `${shown.join(' · ')}${more}`.slice(0, 300),
            url: '/entries',
            tag: 'recurring',
          },
        });
      }
    }
    return out;
  }

  async function forPerson(p: NotifyPerson, at: Date): Promise<void> {
    const tz = zoneOf(p);
    const today = todayIn(tz, at);
    const repo = createRepo(db, p.id);
    runRecurring(repo, today, log, `user ${p.id}`);
    repo.checkBadges(today);
    if (p.subscriptions === 0) return;
    await sendAll(p.id, messagesFor(p, repo, today, hourIn(tz, at)));
  }

  // ---- bookkeeping: one tick at a time, background work tracked for idle() ----

  let pending = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    pending.add(p);
    void p.finally(() => pending.delete(p)).catch(() => {});
    return p;
  };
  let ticking: Promise<void> | null = null;

  async function runTick(): Promise<void> {
    const at = now();
    let people: NotifyPerson[];
    try {
      people = notify.people();
    } catch (err) {
      log(`notifier: failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const p of people) {
      try {
        await forPerson(p, at);
      } catch (err) {
        log(`notifier: failed for user ${p.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      notify.pruneLog(sqlTime(new Date(at.getTime() - LOG_KEEP_DAYS * 86_400_000)));
    } catch (err) {
      log(`notifier: prune failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // bank files nobody confirmed or cancelled within a day, and the lines of finished imports
      // (for everyone, whether or not they open Import again; the first tick runs at startup)
      notify.pruneImports(sqlTime(new Date(at.getTime() - IMPORT_TTL_MS)));
    } catch (err) {
      log(`notifier: import prune failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let stopped = false;
  let timer: unknown;
  const arm = (): void => {
    if (stopped) return;
    timer = setTimer(() => {
      void self.tick().finally(arm);
    }, intervalMs);
  };

  const self: Notifier = {
    publicKey: () => vapidKeys().publicKey,

    recordOrigin(origin) {
      if (!ORIGIN_RE.test(origin)) return;
      notify.initServerValue(KEY_SUBJECT, origin);
    },

    tick() {
      ticking ??= track(runTick()).finally(() => {
        ticking = null;
      });
      return ticking;
    },

    entrySaved(userId) {
      void track((async () => {
        try {
          const p = notify.people().find((x) => x.id === userId);
          if (!p || p.subscriptions === 0 || !p.settings.budget) return;
          const repo = createRepo(db, userId);
          await sendAll(userId, budgetMessages(repo, todayIn(zoneOf(p), now())));
        } catch (err) {
          log(`notifier: budget check failed for user ${userId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      })());
    },

    async sendTest(userId) {
      const v = vapid();
      if (!v) return { sent: 0, failed: notify.subscriptions(userId).length };
      return track(deliver(userId, {
        ttl: HOUR_S,
        urgency: 'high',
        payload: { title: 'Money', body: 'Notifications are on.', url: '/settings', tag: 'test' },
      }, v));
    },

    async idle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },

    start() {
      stopped = false;
      void self.tick();
      arm();
    },

    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      await self.idle();
      pending = new Set();
    },
  };
  return self;
}

function toSubscription(t: PushTarget): PushSubscription {
  return { endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } };
}
