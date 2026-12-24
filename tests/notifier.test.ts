import { createECDH, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { loadMigrations, migrate, openDb, type Db } from '../src/db/index.js';
import { createAuthRepo, createHouseholdRepo, createNotifyRepo, createRepo, type Repo } from '../src/db/repo.js';
import { createNotifier, type PushPayload, type SendFn } from '../src/notifier.js';
import { b64url, type PushResult } from '../src/webpush.js';
import { hourIn } from '../src/months.js';

const CONFIG = { TZ: 'America/New_York', CURRENCY: 'USD' };

/** A subscription a browser could have made (real P-256 key, 16-byte auth). */
function fakeSubscription(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint, p256dh: b64url.encode(ecdh.getPublicKey()), auth: b64url.encode(randomBytes(16)) };
}

interface Sent { endpoint: string; payload: PushPayload }

function setup(opts: { answer?: (endpoint: string) => PushResult | Promise<PushResult> } = {}) {
  const db: Db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (username: string, tz: string | null = null): number => {
    const r = auth.createUser({ username, displayName: username, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    if (tz) auth.setPreferences(r.id, { currency: 'USD', timeZone: tz });
    return r.id;
  };
  let clock = new Date('2026-12-22T12:00:00Z');
  const sent: Sent[] = [];
  const send: SendFn = async (sub, payload) => {
    sent.push({ endpoint: sub.endpoint, payload });
    return opts.answer ? opts.answer(sub.endpoint) : 'ok';
  };
  const logs: string[] = [];
  const notifier = createNotifier({ db, config: CONFIG, send, now: () => clock, log: (m) => logs.push(m) });
  notifier.recordOrigin('https://home.example.ts.net:10000');
  const subscribe = (userId: number, endpoint: string): void =>
    createRepo(db, userId).savePushSubscription(fakeSubscription(endpoint));
  /** Set the clock (UTC) and run one tick; returns what was sent in it. */
  const tickAt = async (iso: string): Promise<Sent[]> => {
    clock = new Date(iso);
    const before = sent.length;
    await notifier.tick();
    return sent.slice(before);
  };
  return { db, mk, notifier, sent, subscribe, tickAt, logs, setClock: (iso: string) => { clock = new Date(iso); } };
}

const EP = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
const cat = (r: Repo, name: string): number => r.listCategories({ kind: 'expense' }).find((c) => c.name === name)!.id;
/** Lock-screen text must not carry money amounts. */
const noMoney = (s: Sent[]) => s.every((m) => !/[$€]\s?\d|\d[.,]\d\d/.test(`${m.payload.title} ${m.payload.body}`));

describe('notifier: daily reminder', () => {
  it('only at the chosen hour, in the person\'s own zone, only with no activity, once a day', async () => {
    const t = setup();
    const ny = t.mk('ny'); // server default zone: America/New_York, 20:00 = 01:00Z
    const paris = t.mk('paris', 'Europe/Paris'); // 20:00 Paris = 19:00Z
    t.subscribe(ny, EP('ny'));
    t.subscribe(paris, EP('paris'));

    expect(await t.tickAt('2026-12-23T00:55:00Z')).toEqual([]); // 19:55 in New York
    const at20 = await t.tickAt('2026-12-23T01:00:00Z'); // 20:00 in New York, 02:00 in Paris
    expect(at20).toHaveLength(1);
    expect(at20[0]).toMatchObject({ endpoint: EP('ny'), payload: { title: 'Daily check-in', body: "Log today's spending.", url: '/add' } });
    expect(await t.tickAt('2026-12-23T01:05:00Z')).toEqual([]); // once per day
    expect(await t.tickAt('2026-12-23T01:55:00Z')).toEqual([]);

    // Paris gets theirs at 20:00 Paris time
    const parisAt20 = await t.tickAt('2026-12-23T19:00:00Z');
    expect(parisAt20.map((s) => s.endpoint)).toEqual([EP('paris')]);

    // the next day again
    expect((await t.tickAt('2026-12-24T01:00:00Z')).map((s) => s.endpoint)).toEqual([EP('ny')]);
  });

  it('not when today already has activity; mentions the streak when there is one', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    const groceries = cat(r, 'Groceries');
    r.createEntry({ date: '2026-12-20', amountCents: 500, categoryId: groceries, note: '' });
    r.checkIn('2026-12-21');
    const remind = await t.tickAt('2026-12-23T01:00:00Z'); // 20:00 on Dec 22 in New York
    expect(remind).toHaveLength(1);
    expect(remind[0]!.payload.body).toBe('Keep your 2-day streak — log today or tap Nothing spent.');

    r.checkIn('2026-12-23');
    expect(await t.tickAt('2026-12-24T01:00:00Z')).toEqual([]); // the 23rd was logged
  });

  it('respects the hour and off setting', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    r.setNotifySettings({ remindHour: 7, budget: true, goals: true, recap: true, recurring: false, due: false });
    expect(await t.tickAt('2026-12-23T01:00:00Z')).toEqual([]);
    expect(await t.tickAt('2026-12-23T12:00:00Z')).toHaveLength(1); // 07:00 New York
    r.setNotifySettings({ remindHour: null, budget: true, goals: true, recap: true, recurring: false, due: false });
    expect(await t.tickAt('2026-12-24T12:00:00Z')).toEqual([]);
  });

  it('nothing for people without a device, and nothing before anyone subscribed over https', async () => {
    const t = setup();
    t.mk('nodevice');
    expect(await t.tickAt('2026-12-23T01:00:00Z')).toEqual([]);

    const db = openDb(':memory:');
    const id = createAuthRepo(db).createUser({ username: 'xx', displayName: 'xx', passwordHash: 'h' });
    if (!id.ok) throw new Error('dup');
    createRepo(db, id.id).savePushSubscription(fakeSubscription(EP('x')));
    const sent: string[] = [];
    const n = createNotifier({ db, config: CONFIG, now: () => new Date('2026-12-23T01:00:00Z'), send: async (s) => { sent.push(s.endpoint); return 'ok'; } });
    await n.tick();
    expect(sent).toEqual([]);
    // …and the reminder wasn't used up: it goes once the origin is known
    n.recordOrigin('https://home.example.ts.net:10000');
    await n.tick();
    expect(sent).toEqual([EP('x')]);
  });
});

describe('notifier: budget alerts', () => {
  it('80 % and 100 % once each, no amounts on the lock screen', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    const groceries = cat(r, 'Groceries');
    r.setBudget(groceries, '2026-12', 10_000);
    r.createEntry({ date: '2026-12-05', amountCents: 7_000, categoryId: groceries, note: '' });
    expect(await t.tickAt('2026-12-22T15:00:00Z')).toEqual([]); // 70 %

    r.createEntry({ date: '2026-12-06', amountCents: 1_500, categoryId: groceries, note: '' });
    const at85 = await t.tickAt('2026-12-22T15:05:00Z');
    expect(at85).toHaveLength(1);
    expect(at85[0]!.payload).toMatchObject({ title: 'Budget alert', body: "Groceries has reached 85% of this month's budget.", url: '/budgets?month=2026-12' });
    expect(await t.tickAt('2026-12-22T15:10:00Z')).toEqual([]);

    r.createEntry({ date: '2026-12-07', amountCents: 2_000, categoryId: groceries, note: '' });
    const at105 = await t.tickAt('2026-12-22T15:15:00Z');
    expect(at105.map((s) => s.payload.body)).toEqual(["Groceries is at 105% of this month's budget."]);
    expect(await t.tickAt('2026-12-22T15:20:00Z')).toEqual([]);
    expect(noMoney(t.sent)).toBe(true);

    // straight past 100 %: one alert, and the 80 % one never follows
    const rent = cat(r, 'Rent');
    r.setBudget(rent, '2026-12', 100_000);
    r.createEntry({ date: '2026-12-01', amountCents: 120_000, categoryId: rent, note: '' });
    expect((await t.tickAt('2026-12-22T15:25:00Z')).map((s) => s.payload.body)).toEqual(["Rent is at 120% of this month's budget."]);
    r.deleteEntryForUndo(r.listEntries('2026-12').find((e) => e.amountCents === 120_000)!.id);
    r.createEntry({ date: '2026-12-01', amountCents: 90_000, categoryId: rent, note: '' });
    expect(await t.tickAt('2026-12-22T15:30:00Z')).toEqual([]);

    // a new month starts over
    r.setBudget(groceries, '2027-01', 10_000);
    r.createEntry({ date: '2027-01-02', amountCents: 9_000, categoryId: groceries, note: '' });
    expect((await t.tickAt('2027-01-02T15:00:00Z')).map((s) => s.payload.body)).toEqual(["Groceries has reached 90% of this month's budget."]);
  });

  it('uses the limit carried forward from an earlier month, plus rollover', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    const groceries = cat(r, 'Groceries');
    r.setBudget(groceries, '2026-10', 10_000); // no December row: October's limit holds
    r.createEntry({ date: '2026-12-05', amountCents: 9_000, categoryId: groceries, note: '' });
    expect((await t.tickAt('2026-12-22T15:00:00Z')).map((s) => s.payload.body)).toEqual(["Groceries has reached 90% of this month's budget."]);

    const rent = cat(r, 'Rent');
    r.setBudget(rent, '2026-11', 10_000);
    r.setRollover(rent, '2026-11'); // nothing spent in November: $100 carried, $200 available
    r.createEntry({ date: '2026-12-05', amountCents: 15_000, categoryId: rent, note: '' }); // 75 %
    expect(await t.tickAt('2026-12-22T15:05:00Z')).toEqual([]);
    r.createEntry({ date: '2026-12-06', amountCents: 2_000, categoryId: rent, note: '' }); // 85 %
    expect((await t.tickAt('2026-12-22T15:10:00Z')).map((s) => s.payload.body)).toEqual(["Rent has reached 85% of this month's budget."]);
  });

  it('entrySaved checks straight away (still once) and only for that person', async () => {
    const t = setup();
    const me = t.mk('me');
    const other = t.mk('other');
    t.subscribe(me, EP('me'));
    t.subscribe(other, EP('other'));
    t.setClock('2026-12-22T15:00:00Z');
    for (const id of [me, other]) {
      const r = createRepo(t.db, id);
      r.setBudget(cat(r, 'Groceries'), '2026-12', 10_000);
      r.createEntry({ date: '2026-12-05', amountCents: 9_000, categoryId: cat(r, 'Groceries'), note: '' });
    }
    t.notifier.entrySaved(me);
    t.notifier.entrySaved(me);
    await t.notifier.idle();
    expect(t.sent.map((s) => s.endpoint)).toEqual([EP('me')]);
  });

  it('off when the person turned budget alerts off', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    r.setNotifySettings({ remindHour: null, budget: false, goals: true, recap: true, recurring: false, due: false });
    r.setBudget(cat(r, 'Groceries'), '2026-12', 10_000);
    r.createEntry({ date: '2026-12-05', amountCents: 9_000, categoryId: cat(r, 'Groceries'), note: '' });
    t.notifier.entrySaved(me);
    await t.notifier.idle();
    expect(await t.tickAt('2026-12-22T15:00:00Z')).toEqual([]);
  });
});

describe('notifier: recap, badges, repeating entries', () => {
  it('recap ready once, on the 1st from 09:00 local, when last month has entries', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    r.setNotifySettings({ remindHour: null, budget: true, goals: false, recap: true, recurring: false, due: false });
    r.createEntry({ date: '2026-12-05', amountCents: 500, categoryId: cat(r, 'Groceries'), note: '' });

    expect(await t.tickAt('2027-01-01T13:55:00Z')).toEqual([]); // 08:55 New York
    const at9 = await t.tickAt('2027-01-01T14:00:00Z');
    expect(at9.map((s) => s.payload)).toEqual([
      { title: 'Monthly recap', body: 'Your December recap is ready.', url: '/recap?month=2026-12', tag: 'recap' },
      // Jan 1: the year in review too (tested on its own below)
      { title: 'Year in review', body: 'Your 2026 in review is ready.', url: '/year?year=2026', tag: 'year' },
    ]);
    expect(await t.tickAt('2027-01-01T14:05:00Z')).toEqual([]);
    expect(await t.tickAt('2027-01-02T14:00:00Z')).toEqual([]);
    // January had nothing: no recap on Feb 1st
    expect(await t.tickAt('2027-02-01T14:00:00Z')).toEqual([]);
  });

  it('goal milestones and streak badges once; shared-goal milestones reach every member', async () => {
    const t = setup();
    const ann = t.mk('ann');
    const ben = t.mk('ben');
    t.subscribe(ann, EP('ann'));
    t.subscribe(ben, EP('ben'));
    for (const id of [ann, ben]) {
      createRepo(t.db, id).setNotifySettings({ remindHour: null, budget: false, goals: true, recap: false, recurring: false, due: false });
    }
    const a = createRepo(t.db, ann);
    const b = createRepo(t.db, ben);
    t.setClock('2026-12-22T15:00:00Z');
    const aSav = a.createAccount({ name: 'Ann HYSA', kind: 'savings', openingCents: 0 }, '2026-12-01');
    const bSav = b.createAccount({ name: 'Ben HYSA', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!aSav.ok || !bSav.ok) throw new Error('account');
    const g = a.createGoal({ kind: 'save', accountId: aSav.id, name: 'Trip', targetCents: 100_000 }, '2026-12-22');
    if (!g.ok) throw new Error('goal');
    const hh = createHouseholdRepo(t.db);
    const shared = hh.create(ann, { name: 'Roof', targetCents: 400_000, byMonth: null }, aSav.id);
    if (!shared.ok) throw new Error('shared');
    expect(hh.join(ben, shared.id, bSav.id)).toBe('ok');
    // a third person (nothing saved, no device): with only two in it, the total (and so any
    // milestone) would be hidden from both
    const cy = t.mk('cy');
    const cSav = createRepo(t.db, cy).createAccount({ name: 'Cy HYSA', kind: 'savings', openingCents: 0 }, '2026-12-01');
    if (!cSav.ok) throw new Error('account');
    expect(hh.join(cy, shared.id, cSav.id)).toBe('ok');

    a.recordDeposit({ accountId: aSav.id, amountCents: 60_000, date: '2026-12-22' }, '2026-12-22');
    const first = await t.tickAt('2026-12-22T15:00:00Z');
    const by = (ep: string) => first.filter((s) => s.endpoint === ep).map((s) => s.payload.title).sort();
    // 25 % and 50 % at once: one push for the highest step, the lower one claimed with it
    expect(by(EP('ann'))).toEqual(['Goal milestone · Trip · 50%']);
    expect(first.find((s) => s.endpoint === EP('ann'))!.payload.tag).toBe(`badge-goal-${g.id}`);
    expect(await t.tickAt('2026-12-22T15:05:00Z')).toEqual([]);

    // 15 % of the shared goal → nothing yet; 25 %+ → both members
    b.recordDeposit({ accountId: bSav.id, amountCents: 50_000, date: '2026-12-22' }, '2026-12-22');
    const shared25 = await t.tickAt('2026-12-22T15:10:00Z');
    expect(shared25.map((s) => [s.endpoint, s.payload.title]).sort()).toEqual([
      [EP('ann'), 'Goal milestone · Roof · 25%'],
      [EP('ben'), 'Goal milestone · Roof · 25%'],
    ]);
    expect(shared25.every((s) => s.payload.url === '/savings')).toBe(true);
    expect(await t.tickAt('2026-12-22T15:15:00Z')).toEqual([]);
    expect(noMoney(t.sent)).toBe(true);
    expect(JSON.stringify(t.sent.filter((s) => s.endpoint === EP('ben')))).not.toContain('Ann HYSA');

    // a 7-day streak badge
    for (let d = 1; d <= 7; d++) b.checkIn(`2026-12-${String(15 + d).padStart(2, '0')}`);
    const streak = await t.tickAt('2026-12-22T15:20:00Z');
    expect(streak.map((s) => [s.endpoint, s.payload.title, s.payload.url])).toEqual([[EP('ben'), 'New badge · 7-day streak', '/progress']]);
    expect(await t.tickAt('2026-12-22T15:25:00Z')).toEqual([]);
  });

  it('posts repeating entries for everyone each tick (devices or not); the digest is opt-in and once a day', async () => {
    const t = setup();
    const me = t.mk('me');
    const nodevice = t.mk('nodevice');
    t.subscribe(me, EP('me'));
    for (const id of [me, nodevice]) {
      const r = createRepo(t.db, id);
      r.setNotifySettings({ remindHour: null, budget: false, goals: false, recap: false, recurring: false, due: false });
      const res = r.createRecurring({ kind: 'expense', amountCents: 120_000, categoryId: cat(r, 'Rent'), note: 'Rent', cadence: 'monthly', day: 23, nextDate: '2026-12-23' });
      if (!res.ok) throw new Error('rule');
    }
    expect(await t.tickAt('2026-12-23T06:00:00Z')).toEqual([]); // 01:00 New York; digest is off
    for (const id of [me, nodevice]) expect(createRepo(t.db, id).listEntries('2026-12')).toHaveLength(1);

    createRepo(t.db, me).setNotifySettings({ remindHour: null, budget: false, goals: false, recap: false, recurring: true, due: false });
    expect(await t.tickAt('2026-12-23T06:05:00Z')).toEqual([]); // 01:05: never overnight
    expect(await t.tickAt('2026-12-23T12:55:00Z')).toEqual([]); // 07:55
    const digest = await t.tickAt('2026-12-23T13:00:00Z'); // 08:00 New York
    expect(digest.map((s) => s.payload)).toEqual([
      { title: 'Repeating entry added', body: 'Rent $1,200.00', url: '/entries', tag: 'recurring' },
    ]);
    expect(await t.tickAt('2026-12-23T13:05:00Z')).toEqual([]);
    expect(createRepo(t.db, me).listEntries('2026-12')).toHaveLength(1); // idempotent
  });

  it('milestones and budget alerts found overnight wait until the morning', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    r.setNotifySettings({ remindHour: null, budget: true, goals: true, recap: false, recurring: false, due: false });
    const sav = r.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 30_000 }, '2026-12-01');
    if (!sav.ok) throw new Error('account');
    expect(r.createGoal({ kind: 'save', accountId: sav.id, name: 'Trip', targetCents: 100_000 }, '2026-12-23').ok).toBe(true);
    const groceries = cat(r, 'Groceries');
    r.setBudget(groceries, '2026-12', 10_000);
    r.createEntry({ date: '2026-12-22', amountCents: 9_000, categoryId: groceries, note: '' });
    expect(await t.tickAt('2026-12-23T05:02:00Z')).toEqual([]); // 00:02 New York
    expect(await t.tickAt('2026-12-23T11:00:00Z')).toEqual([]); // 06:00
    const morning = await t.tickAt('2026-12-23T13:00:00Z'); // 08:00
    expect(morning.map((s) => s.payload.title).sort()).toEqual(['Budget alert', 'Goal milestone · Trip · 25%']);
  });

  it('a goal set at or past several steps: one push, for the highest', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    r.setNotifySettings({ remindHour: null, budget: false, goals: true, recap: false, recurring: false, due: false });
    const sav = r.createAccount({ name: 'HYSA', kind: 'savings', openingCents: 50_000 }, '2026-12-01');
    if (!sav.ok) throw new Error('account');
    const g = r.createGoal({ kind: 'save', accountId: sav.id, name: 'Trip', targetCents: 50_000 }, '2026-12-22');
    if (!g.ok) throw new Error('goal');
    const sent = await t.tickAt('2026-12-22T15:00:00Z');
    expect(sent.map((s) => [s.payload.title, s.payload.tag])).toEqual([['Goal milestone · Trip · reached', `badge-goal-${g.id}`]]);
    const keys = t.db.prepare("SELECT key FROM notify_log WHERE key GLOB 'badge:*' ORDER BY key").pluck().all();
    expect(keys).toEqual([25, 50, 75, 100].map((n) => `badge:goal-${g.id}-${n}`).sort());
    expect(await t.tickAt('2026-12-22T15:05:00Z')).toEqual([]);
    // on Home they're celebrated in step order
    expect(r.takeMilestones()).toEqual([25, 50, 75, 100].map((n) => `goal-${g.id}-${n}`));
  });

  it('a new goal that gets a deleted goal\'s id earns (and pushes) its own milestones', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    r.setNotifySettings({ remindHour: null, budget: false, goals: true, recap: false, recurring: false, due: false });
    const a = r.createAccount({ name: 'Trip fund', kind: 'savings', openingCents: 50_000 }, '2026-12-01');
    if (!a.ok) throw new Error('account');
    const trip = r.createGoal({ kind: 'save', accountId: a.id, name: 'Trip', targetCents: 50_000 }, '2026-12-22');
    if (!trip.ok) throw new Error('goal');
    expect(await t.tickAt('2026-12-22T15:00:00Z')).toHaveLength(1);
    r.takeMilestones();
    expect(r.deleteGoal(trip.id)).toBe(true);
    expect(r.listBadges().filter((b) => b.code.startsWith('goal-'))).toEqual([]);

    const b = r.createAccount({ name: 'Car fund', kind: 'savings', openingCents: 20_000 }, '2026-12-01');
    if (!b.ok) throw new Error('account');
    const car = r.createGoal({ kind: 'save', accountId: b.id, name: 'Car', targetCents: 20_000 }, '2026-12-22');
    if (!car.ok) throw new Error('goal');
    expect(car.id).toBe(trip.id); // SQLite reuses the id
    const sent = await t.tickAt('2026-12-22T15:05:00Z');
    expect(sent.map((s) => s.payload.title)).toEqual(['Goal milestone · Car · reached']);
    expect(r.takeMilestones()).toEqual([25, 50, 75, 100].map((n) => `goal-${car.id}-${n}`));

    // deleting the account takes its goals' badges along too
    expect(r.deleteAccount(b.id)).toBe('ok');
    expect(r.listBadges().filter((x) => x.code.startsWith('goal-'))).toEqual([]);
    expect(t.db.prepare("SELECT COUNT(*) FROM notify_log WHERE key GLOB 'badge:goal-*'").pluck().get()).toBe(0);
  });
});

describe('notifier: delivery', () => {
  it("'gone' removes the subscription; errors are counted and kept", async () => {
    const t = setup({ answer: (ep) => (ep === EP('old') ? 'gone' : ep === EP('flaky') ? 'error' : 'ok') });
    const me = t.mk('me');
    for (const n of ['old', 'flaky', 'good']) t.subscribe(me, EP(n));
    const r = await t.notifier.sendTest(me);
    expect(r).toEqual({ sent: 1, failed: 1 });
    const rows = t.db.prepare('SELECT endpoint, fails, last_ok_at IS NOT NULL AS ok FROM push_subscriptions ORDER BY id').all();
    expect(rows).toEqual([
      { endpoint: EP('flaky'), fails: 1, ok: 0 },
      { endpoint: EP('good'), fails: 0, ok: 1 },
    ]);
    expect(t.logs.some((l) => l.includes('is gone, removed'))).toBe(true);
  });

  it('a push that reached no device is tried again next tick, then not again', async () => {
    let answer: PushResult = 'error';
    const t = setup({ answer: () => answer });
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    expect(await t.tickAt('2026-12-23T01:00:00Z')).toHaveLength(1); // the reminder, failed
    answer = 'ok';
    const again = await t.tickAt('2026-12-23T01:05:00Z');
    expect(again.map((s) => s.payload.title)).toEqual(['Daily check-in']);
    expect(await t.tickAt('2026-12-23T01:10:00Z')).toEqual([]);
  });

  it('one device failing while another takes it: no retry', async () => {
    const t = setup({ answer: (ep) => (ep === EP('bad') ? 'error' : 'ok') });
    const me = t.mk('me');
    t.subscribe(me, EP('bad'));
    t.subscribe(me, EP('good'));
    expect(await t.tickAt('2026-12-23T01:00:00Z')).toHaveLength(2);
    expect(await t.tickAt('2026-12-23T01:05:00Z')).toEqual([]);
  });

  it('a device that keeps failing (not 404/410) is dropped after 10 fails and a week without a delivery', async () => {
    const t = setup({ answer: () => 'error' });
    const me = t.mk('me');
    t.subscribe(me, EP('stale'));
    t.subscribe(me, EP('recent'));
    t.db.prepare("UPDATE push_subscriptions SET created_at = '2026-12-01 00:00:00' WHERE endpoint = ?").run(EP('stale'));
    for (let i = 0; i < 9; i++) await t.notifier.sendTest(me);
    expect(t.db.prepare('SELECT COUNT(*) FROM push_subscriptions').pluck().get()).toBe(2);
    await t.notifier.sendTest(me);
    // 'recent' subscribed today: kept (it may be a short outage)
    expect(t.db.prepare('SELECT endpoint, fails FROM push_subscriptions').all()).toEqual([{ endpoint: EP('recent'), fails: 10 }]);
    expect(t.logs.some((l) => l.includes('kept failing, removed'))).toBe(true);
  });

  it('a send that throws for one person does not stop the others', async () => {
    const t = setup({
      answer: (ep) => {
        if (ep === EP('a')) throw new Error('boom');
        return 'ok';
      },
    });
    const a = t.mk('aa');
    const b = t.mk('bb');
    t.subscribe(a, EP('a'));
    t.subscribe(b, EP('b'));
    const sent = await t.tickAt('2026-12-23T01:00:00Z');
    expect(sent.map((s) => s.endpoint).sort()).toEqual([EP('a'), EP('b')]);
    expect(t.logs.some((l) => l.includes('send threw for user'))).toBe(true);
  });

  it('a person whose data fails does not stop the others', async () => {
    const t = setup();
    const a = t.mk('aa');
    const b = t.mk('bb');
    t.subscribe(a, EP('a'));
    t.subscribe(b, EP('b'));
    // a broken time zone for a (as if the zone database changed)
    t.db.prepare('UPDATE users SET time_zone = ? WHERE id = ?').run('Not/AZone', a);
    const sent = await t.tickAt('2026-12-23T01:00:00Z');
    expect(sent.map((s) => s.endpoint)).toEqual([EP('b')]);
    expect(t.logs.some((l) => l.includes(`failed for user ${a}`))).toBe(true);
  });

  it('prunes dedupe rows older than 120 days', async () => {
    const t = setup();
    const me = t.mk('me');
    const n = createNotifyRepo(t.db);
    n.claim(me, 'old', '2026-08-01 00:00:00');
    n.claim(me, 'recent', '2026-12-01 00:00:00');
    await t.tickAt('2026-12-22T12:00:00Z');
    const keys = t.db.prepare('SELECT key FROM notify_log WHERE user_id = ? ORDER BY key').pluck().all(me);
    expect(keys).toEqual(['recent']);
  });

  it('VAPID keys are made once and kept; the origin is recorded once and must be https', () => {
    const t = setup();
    const key = t.notifier.publicKey();
    expect(b64url.decode(key)).toHaveLength(65);
    const again = createNotifier({ db: t.db, config: CONFIG });
    expect(again.publicKey()).toBe(key);
    const n = createNotifyRepo(t.db);
    expect(n.serverValue('vapid_subject')).toBe('https://home.example.ts.net:10000');
    t.notifier.recordOrigin('https://other.example');
    expect(n.serverValue('vapid_subject')).toBe('https://home.example.ts.net:10000');

    const db = openDb(':memory:');
    const fresh = createNotifier({ db, config: CONFIG });
    for (const bad of ['http://x.example', 'https://x.example/path', 'javascript:alert(1)', 'https://a b']) fresh.recordOrigin(bad);
    expect(createNotifyRepo(db).serverValue('vapid_subject')).toBeUndefined();
  });

  it('start ticks now and on the timer; stop stops it', async () => {
    const t = setup();
    const timers: Array<() => void> = [];
    let cleared = 0;
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const sent: string[] = [];
    const n = createNotifier({
      db: t.db,
      config: CONFIG,
      now: () => new Date('2026-12-23T01:00:00Z'),
      send: async (s) => { sent.push(s.endpoint); return 'ok'; },
      setTimer: (fn) => { timers.push(fn); return timers.length; },
      clearTimer: () => { cleared++; },
    });
    n.start();
    await n.idle();
    expect(sent).toEqual([EP('me')]);
    expect(timers).toHaveLength(1);
    timers[0]!();
    await n.idle();
    await new Promise((r) => setImmediate(r));
    expect(timers).toHaveLength(2); // re-armed after the tick
    await n.stop();
    expect(cleared).toBe(1);
  });
});

describe('hourIn', () => {
  it('gives the local hour, across DST', () => {
    expect(hourIn('America/New_York', new Date('2026-12-23T01:00:00Z'))).toBe(20);
    expect(hourIn('America/New_York', new Date('2026-07-01T00:00:00Z'))).toBe(20);
    expect(hourIn('Europe/Paris', new Date('2026-12-22T23:30:00Z'))).toBe(0);
    expect(hourIn('UTC', new Date('2026-12-22T00:00:00Z'))).toBe(0);
  });
});

describe('notifier: weekly challenges and the year in review', () => {
  it('a won challenge: decided on the tick after Sunday, one push under Goals and badges, no amounts', async () => {
    const t = setup();
    const me = t.mk('me'); // America/New_York
    const off = t.mk('off');
    t.subscribe(me, EP('me'));
    t.subscribe(off, EP('off'));
    const r = createRepo(t.db, me);
    const o = createRepo(t.db, off);
    r.setNotifySettings({ remindHour: null, budget: false, goals: true, recap: false, recurring: false, due: false });
    o.setNotifySettings({ remindHour: null, budget: false, goals: false, recap: false, recurring: false, due: false });
    const won = r.createChallenge({ kind: 'under_amount', categoryId: cat(r, 'Groceries'), target: 10_000 }, '2026-12-22');
    const lost = r.createChallenge({ kind: 'no_category', categoryId: cat(r, 'Eating out'), target: null }, '2026-12-22');
    const offWon = o.createChallenge({ kind: 'under_amount', categoryId: cat(o, 'Groceries'), target: 10_000 }, '2026-12-22');
    if (!won.ok || !lost.ok || !offWon.ok) throw new Error('create');
    r.createEntry({ date: '2026-12-23', amountCents: 9_999, categoryId: cat(r, 'Groceries'), note: '' });
    r.createEntry({ date: '2026-12-23', amountCents: 500, categoryId: cat(r, 'Eating out'), note: '' });

    expect(await t.tickAt('2026-12-27T15:00:00Z')).toEqual([]); // Sunday: not decided yet
    expect(r.getChallenge(won.id, '2026-12-27')?.status).toBe('active');
    // Monday 00:30 in New York: decided, but nothing buzzes before 08:00
    expect(await t.tickAt('2026-12-28T05:30:00Z')).toEqual([]);
    expect(r.getChallenge(won.id, '2026-12-28')?.status).toBe('won');
    expect(r.getChallenge(lost.id, '2026-12-28')?.status).toBe('lost');
    expect(o.getChallenge(offWon.id, '2026-12-28')?.status).toBe('won'); // decided for everyone…
    const at8 = await t.tickAt('2026-12-28T13:00:00Z');
    expect(at8.map((s) => [s.endpoint, s.payload.title, s.payload.body, s.payload.url])).toEqual([
      [EP('me'), 'New badge · Won: Groceries under the limit this week', 'You won a weekly challenge.', '/progress'],
    ]); // …pushed only where Goals and badges is on
    expect(noMoney(at8)).toBe(true);
    expect(await t.tickAt('2026-12-28T13:05:00Z')).toEqual([]);
    expect(await t.tickAt('2026-12-29T13:00:00Z')).toEqual([]);
  });

  it('year in review: Jan 1 from 09:00 local, once, under the recap toggle, only with entries that year', async () => {
    const t = setup();
    const me = t.mk('me'); // America/New_York
    const paris = t.mk('paris', 'Europe/Paris');
    const empty = t.mk('empty');
    const noRecap = t.mk('norecap');
    for (const id of [me, paris, empty, noRecap]) {
      t.subscribe(id, EP(String(id)));
      createRepo(t.db, id).setNotifySettings({ remindHour: null, budget: false, goals: false, recap: id !== noRecap, recurring: false, due: false });
    }
    for (const id of [me, paris, noRecap]) {
      const r = createRepo(t.db, id);
      r.createEntry({ date: '2026-03-05', amountCents: 500, categoryId: cat(r, 'Groceries'), note: '' }); // not December: no monthly recap
    }
    const yearOnly = (s: Sent[]) => s.filter((m) => m.payload.tag === 'year');
    expect(yearOnly(await t.tickAt('2027-01-01T07:55:00Z'))).toEqual([]); // 08:55 in Paris
    const parisAt9 = yearOnly(await t.tickAt('2027-01-01T08:00:00Z'));
    expect(parisAt9.map((s) => [s.endpoint, s.payload])).toEqual([
      [EP(String(paris)), { title: 'Year in review', body: 'Your 2026 in review is ready.', url: '/year?year=2026', tag: 'year' }],
    ]);
    expect(yearOnly(await t.tickAt('2027-01-01T13:55:00Z'))).toEqual([]); // 08:55 in New York
    const nyAt9 = yearOnly(await t.tickAt('2027-01-01T14:00:00Z'));
    expect(nyAt9.map((s) => s.endpoint)).toEqual([EP(String(me))]);
    expect(noMoney(nyAt9)).toBe(true);
    expect(yearOnly(await t.tickAt('2027-01-01T20:00:00Z'))).toEqual([]);
    expect(yearOnly(await t.tickAt('2027-01-02T14:00:00Z'))).toEqual([]); // only on the 1st
  });
});

describe('notifier: card and loan payments due', () => {
  /** Everything but the payment reminder off. */
  const onlyDue = (r: Repo, due = true): void =>
    r.setNotifySettings({ remindHour: null, budget: false, goals: false, recap: false, recurring: false, due });
  function debt(r: Repo, input: Partial<Parameters<Repo['createAccount']>[0]> = {}, today = '2026-12-01'): number {
    const res = r.createAccount({ name: 'Visa', kind: 'card', openingCents: 30_000, aprBp: 0, dueDay: 24, ...input }, today);
    if (!res.ok) throw new Error(`createAccount: ${res.error}`);
    return res.id;
  }
  const bodies = (s: Sent[]) => s.map((m) => m.payload.body);

  it('the day before and on the due day, at the morning hour, once each, no amounts', async () => {
    const t = setup();
    const me = t.mk('me'); // America/New_York: 08:00 = 13:00Z
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r);
    expect(await t.tickAt('2026-12-22T13:00:00Z')).toEqual([]); // two days before
    expect(await t.tickAt('2026-12-23T12:55:00Z')).toEqual([]); // 07:55: not before the morning
    const before = await t.tickAt('2026-12-23T13:00:00Z');
    expect(before.map((s) => s.payload)).toEqual([
      { title: 'Payment reminder', body: 'Payment due tomorrow: Visa', url: '/savings#debts', tag: `due-${visa}` },
    ]);
    expect(noMoney(before)).toBe(true);
    expect(await t.tickAt('2026-12-23T13:05:00Z')).toEqual([]);
    expect(await t.tickAt('2026-12-23T22:00:00Z')).toEqual([]);
    const on = await t.tickAt('2026-12-24T13:00:00Z');
    expect(on.map((s) => s.payload)).toEqual([
      { title: 'Payment reminder', body: 'Payment due today: Visa', url: '/savings#debts', tag: `due-${visa}` },
    ]);
    expect(await t.tickAt('2026-12-24T18:00:00Z')).toEqual([]);
    expect(await t.tickAt('2026-12-25T13:00:00Z')).toEqual([]); // the day after: nothing
  });

  it('once per due date even after a restart (deduped in notify_log)', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    onlyDue(createRepo(t.db, me));
    debt(createRepo(t.db, me));
    expect(bodies(await t.tickAt('2026-12-23T13:00:00Z'))).toEqual(['Payment due tomorrow: Visa']);
    const sent: string[] = [];
    const again = createNotifier({
      db: t.db, config: CONFIG, now: () => new Date('2026-12-23T15:00:00Z'),
      send: async (_s, p) => { sent.push(p.body); return 'ok'; },
    });
    await again.tick();
    expect(sent).toEqual([]);
    expect(t.db.prepare("SELECT key FROM notify_log WHERE key LIKE 'due:%'").pluck().all()).toEqual([
      expect.stringMatching(/^due:\d+:2026-12-24:before$/),
    ]);
  });

  it('nothing once a payment was made to it this month; still on the day if paid only last month', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r, {}, '2026-11-01');
    const loan = debt(r, { name: 'Car loan', kind: 'loan' }, '2026-11-01');
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-12-05' }, '2026-12-05').ok).toBe(true);
    expect(r.recordPayment({ fromId: null, toId: loan, amountCents: 5_000, date: '2026-11-24' }, '2026-11-24').ok).toBe(true);
    expect(bodies(await t.tickAt('2026-12-23T13:00:00Z'))).toEqual(['Payment due tomorrow: Car loan']);
    // paid after the day-before reminder: no on-the-day one
    expect(r.recordPayment({ fromId: null, toId: loan, amountCents: 5_000, date: '2026-12-23' }, '2026-12-23').ok).toBe(true);
    expect(await t.tickAt('2026-12-24T13:00:00Z')).toEqual([]);
  });

  it('nothing with nothing owed, no due day, archived, or for someone else\'s card', async () => {
    const t = setup();
    const me = t.mk('me');
    const sam = t.mk('sam');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    debt(r, { name: 'Paid off', openingCents: 0 });
    debt(r, { name: 'No day', dueDay: null });
    const old = debt(r, { name: 'Old card' });
    expect(r.setAccountArchived(old, true)).toBe(true);
    debt(createRepo(t.db, sam), { name: 'Sam card' }); // Sam has no device; never on mine
    expect(await t.tickAt('2026-12-23T13:00:00Z')).toEqual([]);
    expect(await t.tickAt('2026-12-24T13:00:00Z')).toEqual([]);
  });

  it('respects the choice; on by default for people who never chose', async () => {
    const t = setup();
    const me = t.mk('me');
    const other = t.mk('other');
    t.subscribe(me, EP('me'));
    t.subscribe(other, EP('other'));
    onlyDue(createRepo(t.db, me), false);
    debt(createRepo(t.db, me));
    debt(createRepo(t.db, other));
    const sent = await t.tickAt('2026-12-23T13:00:00Z');
    expect(sent.filter((s) => s.payload.url === '/savings#debts').map((s) => s.endpoint)).toEqual([EP('other')]);
  });

  it('in the person\'s own time zone', async () => {
    const t = setup();
    const paris = t.mk('paris', 'Europe/Paris'); // 08:00 Paris = 07:00Z
    t.subscribe(paris, EP('paris'));
    const r = createRepo(t.db, paris);
    onlyDue(r);
    debt(r);
    expect(await t.tickAt('2026-12-23T06:55:00Z')).toEqual([]);
    expect(bodies(await t.tickAt('2026-12-23T07:00:00Z'))).toEqual(['Payment due tomorrow: Visa']);
    // 08:00 on the 24th in Paris (still 02:00 in New York, where nothing would be sent yet)
    expect(bodies(await t.tickAt('2026-12-24T07:00:00Z'))).toEqual(['Payment due today: Visa']);
  });

  it('a due day past the month\'s end falls on its last day (31 → Feb 28)', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    debt(r, { dueDay: 31 }, '2027-01-01');
    expect(await t.tickAt('2027-02-26T13:00:00Z')).toEqual([]);
    expect(bodies(await t.tickAt('2027-02-27T13:00:00Z'))).toEqual(['Payment due tomorrow: Visa']);
    expect(bodies(await t.tickAt('2027-02-28T13:00:00Z'))).toEqual(['Payment due today: Visa']);
    expect(await t.tickAt('2027-03-01T13:00:00Z')).toEqual([]);
  });

  it('due on the 1st: a late payment for Dec 1 does not cover Jan 1, so the day before still reminds', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r, { dueDay: 1 });
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-12-02' }, '2026-12-02').ok).toBe(true);
    expect(bodies(await t.tickAt('2026-12-31T13:00:00Z'))).toEqual(['Payment due tomorrow: Visa']);
  });

  it('a payment since the due date before covers it, even in the month before (paid Dec 31 for Jan 1)', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r, { dueDay: 1 }, '2026-11-15');
    // Nov 30 covers Dec 1: nothing on Dec 1, and on Dec 31 the reminder is for Jan 1
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-11-30' }, '2026-11-30').ok).toBe(true);
    expect(await t.tickAt('2026-12-01T13:00:00Z')).toEqual([]);
    expect(bodies(await t.tickAt('2026-12-31T13:00:00Z'))).toEqual(['Payment due tomorrow: Visa']);
    // paid the same day, after the day-before reminder: nothing on Jan 1
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-12-31' }, '2026-12-31').ok).toBe(true);
    expect(await t.tickAt('2027-01-01T13:00:00Z')).toEqual([]);
  });

  it('paid early in the month before (Dec 30 for Jan 3): no reminder on Jan 2 or Jan 3', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r, { dueDay: 3 }, '2026-12-01');
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-12-02' }, '2026-12-02').ok).toBe(true);
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-12-30' }, '2026-12-30').ok).toBe(true);
    expect(await t.tickAt('2027-01-02T13:00:00Z')).toEqual([]);
    expect(await t.tickAt('2027-01-03T13:00:00Z')).toEqual([]);
  });

  it('a payment scheduled after the due date does not stop the reminder', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r);
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 5_000, date: '2026-12-28' }, '2026-12-20').ok).toBe(true);
    expect(bodies(await t.tickAt('2026-12-23T13:00:00Z'))).toEqual(['Payment due tomorrow: Visa']);
    expect(bodies(await t.tickAt('2026-12-24T13:00:00Z'))).toEqual(['Payment due today: Visa']);
  });

  it('nothing for a card paid down to nothing last month (no payment this month)', async () => {
    const t = setup();
    const me = t.mk('me');
    t.subscribe(me, EP('me'));
    const r = createRepo(t.db, me);
    onlyDue(r);
    const visa = debt(r, { openingCents: 30_000 }, '2026-10-01');
    expect(r.recordPayment({ fromId: null, toId: visa, amountCents: 30_000, date: '2026-11-10' }, '2026-11-10').ok).toBe(true);
    expect(await t.tickAt('2026-12-23T13:00:00Z')).toEqual([]);
    expect(await t.tickAt('2026-12-24T13:00:00Z')).toEqual([]);
  });
});

describe('migration 11', () => {
  it('adds the payment reminder choice, on for choices saved before it', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, loadMigrations().slice(0, 10));
    db.prepare("INSERT INTO users (id, username, display_name, password_hash) VALUES (1, 'me', 'Me', 'h')").run();
    db.prepare('INSERT INTO notify_settings (user_id, remind_hour, budget, recurring) VALUES (1, 7, 0, 1)').run();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(db.prepare('SELECT remind_hour, budget, goals, recap, recurring, due FROM notify_settings').get())
      .toEqual({ remind_hour: 7, budget: 0, goals: 1, recap: 1, recurring: 1, due: 1 });
    expect(createRepo(db, 1).notifySettings()).toEqual({ remindHour: 7, budget: false, goals: true, recap: true, recurring: true, due: true });
    expect(() => db.prepare('UPDATE notify_settings SET due = 2').run()).toThrow(/CHECK/);
  });
});
