/** Push notifications: each person's devices and choices, and the notifier's cross-person repo. */
import type { Db } from './index.js';
import type { Uid } from './common.js';

// ---- push notification settings (shared by the user-scoped repo and the notifier's) ----

/** Which pushes a person wants. A missing notify_settings row means DEFAULT_NOTIFY. */
export interface NotifySettings {
  /** Local hour (0–23) for the daily reminder; null = off. */
  remindHour: number | null;
  budget: boolean;
  goals: boolean;
  recap: boolean;
  recurring: boolean;
  /** Card and loan payments: the day before the due day, and on it, while still unpaid. */
  due: boolean;
}

export const DEFAULT_NOTIFY: Readonly<NotifySettings> = { remindHour: 20, budget: true, goals: true, recap: true, recurring: false, due: true };

/** Phones/browsers kept per person (the oldest goes when another is added). */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

interface NotifySettingsRow {
  remindHour: number | null;
  budget: number;
  goals: number;
  recap: number;
  recurring: number;
  due: number;
}

const NOTIFY_SETTINGS_SELECT =
  'SELECT remind_hour AS remindHour, budget, goals, recap, recurring, due FROM notify_settings';

const toNotifySettings = (r: NotifySettingsRow | undefined): NotifySettings =>
  r
    ? { remindHour: r.remindHour, budget: r.budget === 1, goals: r.goals === 1, recap: r.recap === 1, recurring: r.recurring === 1, due: r.due === 1 }
    : { ...DEFAULT_NOTIFY };

/** Push methods of a person's repo (their own devices and choices). */
export function pushMethods(db: Db, uid: Uid) {
  return {
    // ---- push notifications (this person's own devices and choices) ----
    /**
     * Save this browser's push subscription for the signed-in person. The endpoint is UNIQUE:
     * if someone else had saved the same endpoint (another person signed in on the same phone
     * and browser), it moves to this person — that browser now gets this person's
     * notifications, never both. Keeps the newest MAX_PUSH_SUBSCRIPTIONS per person.
     */
    savePushSubscription(s: { endpoint: string; p256dh: string; auth: string }): void {
      db.transaction(() => {
        db.prepare(
          `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
           ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
             created_at = datetime('now'), last_ok_at = NULL, fails = 0`,
        ).run(uid(), s.endpoint, s.p256dh, s.auth);
        db.prepare(
          `DELETE FROM push_subscriptions WHERE user_id = ? AND id NOT IN (
             SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)`,
        ).run(uid(), uid(), MAX_PUSH_SUBSCRIPTIONS);
      })();
    },

    /** Remove one of this person's own subscriptions (someone else's endpoint is left alone). */
    removePushSubscription(endpoint: string): boolean {
      return db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(endpoint, uid()).changes > 0;
    },

    pushSubscriptionCount(): number {
      return db.prepare('SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?').pluck().get(uid()) as number;
    },

    /** Which notifications this person wants (the defaults when they never chose). */
    notifySettings(): NotifySettings {
      return toNotifySettings(db.prepare(`${NOTIFY_SETTINGS_SELECT} WHERE user_id = ?`).get(uid()) as NotifySettingsRow | undefined);
    },

    setNotifySettings(s: NotifySettings): void {
      db.prepare(
        `INSERT INTO notify_settings (user_id, remind_hour, budget, goals, recap, recurring, due) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET remind_hour = excluded.remind_hour, budget = excluded.budget,
           goals = excluded.goals, recap = excluded.recap, recurring = excluded.recurring, due = excluded.due`,
      ).run(uid(), s.remindHour, s.budget ? 1 : 0, s.goals ? 1 : 0, s.recap ? 1 : 0, s.recurring ? 1 : 0, s.due ? 1 : 0);
    },
  };
}

// ---------------------------------------------------------------- notifier (cross-user)

export interface PushTarget {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface NotifyPerson {
  id: number;
  /** NULL = the server's TZ / CURRENCY. */
  timeZone: string | null;
  currency: string | null;
  subscriptions: number;
  settings: NotifySettings;
}

/**
 * What the push scheduler needs across people, and nothing more: who exists (id, zone,
 * currency, how many devices, their notification choices), each person's subscriptions, the
 * dedupe log, and server-wide values (the VAPID keys). Each person's own data is read through
 * `createRepo(db, id)`, which stays limited to that person.
 */
/** A device is dropped after this many failed sends in a row… */
export const PUSH_MAX_FAILS = 10;
/** …when it also hasn't taken a push for this many days. */
export const PUSH_STALE_DAYS = 7;

export function createNotifyRepo(db: Db) {
  return {
    /** A server-wide value (VAPID keys, the app's https origin), or undefined. */
    serverValue(name: string): string | undefined {
      return db.prepare('SELECT value FROM server_keys WHERE name = ?').pluck().get(name) as string | undefined;
    },

    /**
     * Store values only if none of the names is set yet (all or nothing), then return what is
     * stored. Two processes racing both end up with the same values.
     */
    initServerValues(values: Record<string, string>): Record<string, string> {
      return db.transaction(() => {
        const names = Object.keys(values);
        const have = names.filter((n) => db.prepare('SELECT EXISTS (SELECT 1 FROM server_keys WHERE name = ?)').pluck().get(n) === 1);
        if (have.length === 0) {
          const ins = db.prepare('INSERT INTO server_keys (name, value) VALUES (?, ?)');
          for (const n of names) ins.run(n, values[n]);
        }
        const out: Record<string, string> = {};
        for (const n of names) {
          const v = db.prepare('SELECT value FROM server_keys WHERE name = ?').pluck().get(n) as string | undefined;
          if (v !== undefined) out[n] = v;
        }
        return out;
      })();
    },

    /** Set a server-wide value once; returns the stored one (the first writer wins). */
    initServerValue(name: string, value: string): string {
      db.prepare('INSERT OR IGNORE INTO server_keys (name, value) VALUES (?, ?)').run(name, value);
      return db.prepare('SELECT value FROM server_keys WHERE name = ?').pluck().get(name) as string;
    },

    /** Everyone, with their zone, currency, device count and notification choices. */
    people(): NotifyPerson[] {
      const rows = db.prepare(
        `SELECT u.id, u.time_zone AS timeZone, u.currency,
                (SELECT COUNT(*) FROM push_subscriptions p WHERE p.user_id = u.id) AS subscriptions,
                s.user_id IS NOT NULL AS hasSettings, s.remind_hour AS remindHour, s.budget, s.goals, s.recap, s.recurring, s.due
         FROM users u LEFT JOIN notify_settings s ON s.user_id = u.id ORDER BY u.id`,
      ).all() as Array<{ id: number; timeZone: string | null; currency: string | null; subscriptions: number; hasSettings: number } & NotifySettingsRow>;
      return rows.map((r) => ({
        id: r.id,
        timeZone: r.timeZone,
        currency: r.currency,
        subscriptions: r.subscriptions,
        settings: toNotifySettings(r.hasSettings === 1 ? r : undefined),
      }));
    },

    /** One person's devices. */
    subscriptions(userId: number): PushTarget[] {
      return db.prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? ORDER BY id')
        .all(userId) as PushTarget[];
    },

    pushDelivered(id: number, at: string): void {
      db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, fails = 0 WHERE id = ?').run(at, id);
    },

    /**
     * One more failed send (a delivery resets the count). A device that keeps failing for
     * anything but 404/410 (403 after a key change, 400, 413…) is dropped once it has failed
     * PUSH_MAX_FAILS times in a row and hasn't taken a push for PUSH_STALE_DAYS (counted from
     * when it subscribed if it never has). True: it was removed. The phone subscribes again the
     * next time the app is opened.
     */
    pushFailed(id: number, at: string): boolean {
      return db.transaction((): boolean => {
        db.prepare('UPDATE push_subscriptions SET fails = fails + 1 WHERE id = ?').run(id);
        return db.prepare(
          `DELETE FROM push_subscriptions WHERE id = ? AND fails >= ?
             AND COALESCE(last_ok_at, created_at) < datetime(?, ?)`,
        ).run(id, PUSH_MAX_FAILS, at, `-${PUSH_STALE_DAYS} days`).changes > 0;
      })();
    },

    /** The push service says this subscription is gone (404/410). */
    removeSubscription(id: number): void {
      db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
    },

    /** Dedupe: true the first time `key` is claimed for this person, false ever after (until pruned). */
    claim(userId: number, key: string, at: string): boolean {
      return db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key, sent_at) VALUES (?, ?, ?)').run(userId, key, at).changes > 0;
    },

    /** Give claims back (a push that reached no device), so the next tick can try again. */
    release(userId: number, keys: string[]): void {
      const del = db.prepare('DELETE FROM notify_log WHERE user_id = ? AND key = ?');
      db.transaction(() => {
        for (const k of keys) del.run(userId, k);
      })();
    },

    /** Forget dedupe rows older than `before` ('YYYY-MM-DD HH:MM:SS', UTC). */
    /**
     * Everyone's bank-import previews started before `cutoff` ('YYYY-MM-DD HH:MM:SS', UTC) go,
     * with their file text and lines (an import that was never confirmed or cancelled), and the
     * lines of every finished import (only its count is kept). Returns the batches removed.
     */
    pruneImports(cutoff: string): number {
      return db.transaction((): number => {
        db.prepare("DELETE FROM import_rows WHERE batch_id IN (SELECT id FROM import_batches WHERE status <> 'preview')").run();
        db.prepare("UPDATE import_batches SET source = NULL WHERE status <> 'preview' AND source IS NOT NULL").run();
        return db.prepare('DELETE FROM import_batches WHERE created_at < ?').run(cutoff).changes;
      })();
    },

    pruneLog(before: string): number {
      return db.prepare('DELETE FROM notify_log WHERE sent_at < ?').run(before).changes;
    },
  };
}

export type NotifyRepo = ReturnType<typeof createNotifyRepo>;
