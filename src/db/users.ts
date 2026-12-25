/** Accounts and sessions (not scoped to one person): tools/users.ts, sign-in and the session store. */
import type { Db } from './index.js';
import { isConstraint } from './common.js';
import { seedCategoriesForUser } from './categories.js';

export interface User {
  id: number;
  username: string;
  displayName: string;
  passwordHash: string;
  /** Signed in with a temporary password: must choose their own before using the app. */
  mustChangePassword: boolean;
  /** Their own currency and time zone; null = the server's default. */
  currency: string | null;
  timeZone: string | null;
}

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  must_change_password: number;
  currency: string | null;
  time_zone: string | null;
}
const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  passwordHash: r.password_hash,
  mustChangePassword: r.must_change_password === 1,
  currency: r.currency,
  timeZone: r.time_zone,
});

export type CreateUserResult =
  | { ok: true; id: number; adoptedExisting: boolean }
  | { ok: false; error: 'duplicate' };

export function createAuthRepo(db: Db) {
  /**
   * Sign someone out everywhere: their sessions, and their devices' push subscriptions (a phone
   * that was signed out must stop getting their notifications; a phone they're still using
   * subscribes again on its next signed-in page). Returns how many sessions ended.
   */
  const destroyUserSessions = (userId: number): number =>
    db.transaction((): number => {
      db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId);
      return db.prepare("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?").run(userId).changes;
    })();
  return {
    // ---- users ----
    /**
     * Data saved before accounts existed has no owner; the first account created takes it over.
     * Every other new account starts with the default categories.
     */
    createUser(input: {
      username: string;
      displayName: string;
      passwordHash: string;
      /** A temporary password: they choose their own at first sign-in. */
      mustChangePassword?: boolean;
    }): CreateUserResult {
      try {
        return db.transaction((): CreateUserResult => {
          const id = Number(
            db.prepare(
              'INSERT INTO users (username, display_name, password_hash, must_change_password) VALUES (?, ?, ?, ?)',
            ).run(input.username, input.displayName, input.passwordHash, input.mustChangePassword ? 1 : 0)
              .lastInsertRowid,
          );
          const adopted = db.prepare('UPDATE categories SET user_id = ? WHERE user_id IS NULL').run(id).changes;
          db.prepare('UPDATE entries SET user_id = ? WHERE user_id IS NULL').run(id);
          if (adopted === 0) seedCategoriesForUser(db, id);
          return { ok: true, id, adoptedExisting: adopted > 0 };
        })();
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        throw err;
      }
    },

    getUser(id: number): User | undefined {
      const r = db.prepare(
        'SELECT id, username, display_name, password_hash, must_change_password, currency, time_zone FROM users WHERE id = ?',
      ).get(id) as UserRow | undefined;
      return r && toUser(r);
    },

    getUserByUsername(username: string): User | undefined {
      const r = db.prepare(
        'SELECT id, username, display_name, password_hash, must_change_password, currency, time_zone FROM users WHERE username = ?',
      ).get(username) as UserRow | undefined;
      return r && toUser(r);
    },

    listUsers(): Array<{ username: string; displayName: string; entries: number; mustChangePassword: boolean }> {
      const rows = db.prepare(
        `SELECT u.username, u.display_name AS displayName, u.must_change_password AS mustChange,
           (SELECT COUNT(*) FROM entries e WHERE e.user_id = u.id) AS entries
         FROM users u ORDER BY u.username`,
      ).all() as Array<{ username: string; displayName: string; entries: number; mustChange: number }>;
      return rows.map(({ mustChange, ...r }) => ({ ...r, mustChangePassword: mustChange === 1 }));
    },

    countUsers(): number {
      return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    },

    /**
     * New password; signs that person out everywhere. `temporary`: set on the server for
     * someone else, so they must choose their own at the next sign-in.
     */
    /** Their currency and time zone (validated by the caller). Amounts are not converted. */
    setPreferences(userId: number, prefs: { currency: string; timeZone: string }): boolean {
      return db.prepare('UPDATE users SET currency = ?, time_zone = ? WHERE id = ?')
        .run(prefs.currency, prefs.timeZone, userId).changes > 0;
    },

    setPasswordHash(userId: number, hash: string, opts: { temporary?: boolean } = {}): boolean {
      return db.transaction(() => {
        const ok = db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?')
          .run(hash, opts.temporary ? 1 : 0, userId).changes > 0;
        destroyUserSessions(userId);
        return ok;
      })();
    },

    /**
     * Someone replacing their own password. Only goes through if the password is still the one
     * they started from (an admin reset or removal in the meantime wins). Clears the temporary
     * flag and signs them out everywhere. False: nothing changed.
     */
    changeOwnPassword(userId: number, oldHash: string, newHash: string): boolean {
      return db.transaction(() => {
        const ok = db.prepare(
          'UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ? AND password_hash = ?',
        ).run(newHash, userId, oldHash).changes > 0;
        if (ok) destroyUserSessions(userId);
        return ok;
      })();
    },

    /** Removes the account and all of its data (entries, money accounts, goals, budgets, categories, sessions). */
    deleteUser(userId: number): boolean {
      return db.transaction(() => {
        db.prepare('DELETE FROM entries WHERE user_id = ?').run(userId);
        // repeating rules point at categories with RESTRICT: clear them before the cascade
        db.prepare('DELETE FROM recurring WHERE user_id = ?').run(userId);
        destroyUserSessions(userId);
        return db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes > 0; // the rest cascades
      })();
    },

    destroyUserSessions,

    // ---- sessions (express-session store) ----
    getSession(sid: string, nowMs: number): string | undefined {
      const r = db
        .prepare('SELECT data FROM sessions WHERE sid = ? AND expires > ?')
        .get(sid, nowMs) as { data: string } | undefined;
      return r?.data;
    },

    setSession(sid: string, data: string, expiresMs: number): void {
      db.prepare(
        `INSERT INTO sessions (sid, data, expires) VALUES (?, ?, ?)
         ON CONFLICT (sid) DO UPDATE SET data = excluded.data, expires = excluded.expires`,
      ).run(sid, data, expiresMs);
    },

    /**
     * Pushes a session's stored expiry out to `expiresMs`, but only when that moves it by more
     * than `slackMs`: rolling sessions touch on every request, and this way most page views
     * write nothing. The stored expiry stays at most `slackMs` short of the cookie's. True if
     * it was written.
     */
    touchSession(sid: string, expiresMs: number, slackMs = 0): boolean {
      return db.prepare('UPDATE sessions SET expires = ? WHERE sid = ? AND expires < ?')
        .run(expiresMs, sid, expiresMs - slackMs).changes > 0;
    },

    destroySession(sid: string): void {
      db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
    },

    pruneSessions(nowMs: number): number {
      return db.prepare('DELETE FROM sessions WHERE expires <= ?').run(nowMs).changes;
    },

    /** Everyone out: every session, and every device's push subscription. */
    clearSessions(): number {
      return db.transaction((): number => {
        db.prepare('DELETE FROM push_subscriptions').run();
        return db.prepare('DELETE FROM sessions').run().changes;
      })();
    },

    /** Signing out on one phone: that browser's subscription stops getting this person's pushes. */
    removePushSubscription(userId: number, endpoint: string): boolean {
      return db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint).changes > 0;
    },
  };
}

export type AuthRepo = ReturnType<typeof createAuthRepo>;
