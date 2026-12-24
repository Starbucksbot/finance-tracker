import { createECDH, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createNotifyRepo, createRepo, DEFAULT_NOTIFY } from '../src/db/repo.js';
import { createNotifier, type PushPayload } from '../src/notifier.js';
import { b64url } from '../src/webpush.js';
import { addUser, signInAs, PASSWORD, USERNAME } from './helpers.js';

const EP = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;

function subscription(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint, expirationTime: null, keys: { p256dh: b64url.encode(ecdh.getPublicKey()), auth: b64url.encode(randomBytes(16)) } };
}

/** The app with a notifier whose sends are recorded instead of going out. */
async function setup() {
  const db = openDb(':memory:');
  const userId = addUser(db, USERNAME);
  const samId = addUser(db, 'sam');
  const sent: Array<{ endpoint: string; payload: PushPayload }> = [];
  const config = loadConfig({ NODE_ENV: 'test', SESSION_SECRET: 's'.repeat(40) });
  const notifier = createNotifier({
    db,
    config,
    now: () => new Date('2026-12-22T15:00:00Z'),
    send: async (sub, payload) => {
      sent.push({ endpoint: sub.endpoint, payload });
      return 'ok';
    },
  });
  const logs: string[] = [];
  const app = createApp({ config, db, notifier, log: (m) => logs.push(m), failDelayMs: 0, now: () => Date.parse('2026-12-22T15:00:00Z') });
  const me = await signInAs({ app }, USERNAME, PASSWORD);
  const sam = await signInAs({ app }, 'sam', PASSWORD);
  /** JSON POST with the CSRF header, as app.js sends it (over https behind Funnel). */
  const json = (who: typeof me, url: string, body: unknown, token: string | null = who.token) => {
    const r = request(app).post(url).set('Cookie', who.cookie).set('X-Forwarded-Proto', 'https')
      .set('Host', 'home.example.ts.net:10000').set('Content-Type', 'application/json');
    if (token !== null) r.set('X-CSRF-Token', token);
    return r.send(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const endpoints = (id: number): string[] =>
    db.prepare('SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY id').pluck().all(id) as string[];
  return { db, app, me, sam, userId, samId, sent, json, endpoints, notifier, logs };
}

describe('push routes', () => {
  it('GET /push/key gives the VAPID public key (made once, kept); signed in only', async () => {
    const t = await setup();
    const res = await t.me.get('/push/key');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const key = res.body.key as string;
    expect(b64url.decode(key)).toHaveLength(65);
    expect((await t.sam.get('/push/key')).body.key).toBe(key);
    expect(createNotifyRepo(t.db).serverValue('vapid_public')).toBe(key);
    expect((await request(t.app).get('/push/key')).status).toBe(302);
  });

  it('subscribe works with an FCM endpoint and records the https origin', async () => {
    const t = await setup();
    const res = await t.json(t.me, '/push/subscribe', subscription(EP('phone')));
    expect(res.status).toBe(201);
    expect(t.endpoints(t.userId)).toEqual([EP('phone')]);
    expect(createNotifyRepo(t.db).serverValue('vapid_subject')).toBe('https://home.example.ts.net:10000');
    // the same phone again: still one row
    expect((await t.json(t.me, '/push/subscribe', subscription(EP('phone')))).status).toBe(201);
    expect(t.endpoints(t.userId)).toEqual([EP('phone')]);
  });

  it('refuses endpoints off the allowlist and bad keys; stores nothing', async () => {
    const t = await setup();
    const good = subscription(EP('x'));
    const bad: unknown[] = [
      subscription('http://fcm.googleapis.com/fcm/send/x'),
      subscription('https://evil.example/push'),
      subscription('https://fcm.googleapis.com.evil.example/x'),
      subscription('https://user:pw@fcm.googleapis.com/x'),
      subscription('https://fcm.googleapis.com:8443/x'),
      subscription('https://127.0.0.1/x'),
      subscription('https://localhost/x'),
      subscription(`https://fcm.googleapis.com/${'a'.repeat(1000)}`),
      { ...good, keys: { ...good.keys, p256dh: b64url.encode(randomBytes(65)) } }, // not a point on the curve
      { ...good, keys: { ...good.keys, auth: b64url.encode(randomBytes(8)) } },
      { ...good, keys: { ...good.keys, p256dh: 'not base64!' } },
      { endpoint: EP('x') },
      {},
      'not json',
    ];
    for (const body of bad) {
      const res = await t.json(t.me, '/push/subscribe', body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(t.endpoints(t.userId)).toEqual([]);
    // a form post isn't JSON either
    const form = await request(t.app).post('/push/subscribe').set('Cookie', t.me.cookie).type('form')
      .send({ _csrf: t.me.token, endpoint: EP('x') });
    expect(form.status).toBe(400);
    // over 4 kB
    const big = await t.json(t.me, '/push/subscribe', { ...good, pad: 'x'.repeat(5000) });
    expect(big.status).toBe(413);
    expect(t.endpoints(t.userId)).toEqual([]);
  });

  it('every POST needs the CSRF header', async () => {
    const t = await setup();
    for (const url of ['/push/subscribe', '/push/unsubscribe', '/push/test']) {
      expect((await t.json(t.me, url, subscription(EP('x')), null)).status, url).toBe(403);
      expect((await t.json(t.me, url, subscription(EP('x')), 'f'.repeat(64))).status, url).toBe(403);
    }
    expect(t.endpoints(t.userId)).toEqual([]);
    const settings = await request(t.app).post('/settings/notifications').set('Cookie', t.me.cookie).type('form')
      .send({ remindHour: '20' });
    expect(settings.status).toBe(403);
    // and a sign-in
    const anon = await request(t.app).post('/push/subscribe').set('Content-Type', 'application/json').send('{}');
    expect(anon.status).toBe(403);
  });

  it("isolation: one person can't remove another's subscription; re-subscribing the same endpoint moves it", async () => {
    const t = await setup();
    await t.json(t.me, '/push/subscribe', subscription(EP('mine')));
    const res = await t.json(t.sam, '/push/unsubscribe', { endpoint: EP('mine') });
    expect(res.status).toBe(200); // same answer either way: nothing to learn
    expect(t.endpoints(t.userId)).toEqual([EP('mine')]);

    // The endpoint is UNIQUE (it belongs to one browser). If Sam signs in on that same browser
    // and turns notifications on, the browser now gets Sam's notifications — never both.
    await t.json(t.sam, '/push/subscribe', subscription(EP('mine')));
    expect(t.endpoints(t.userId)).toEqual([]);
    expect(t.endpoints(t.samId)).toEqual([EP('mine')]);

    // Own unsubscribe works
    expect((await t.json(t.sam, '/push/unsubscribe', { endpoint: EP('mine') })).status).toBe(200);
    expect(t.endpoints(t.samId)).toEqual([]);
    expect((await t.json(t.sam, '/push/unsubscribe', { endpoint: 'https://evil.example/' })).status).toBe(400);
  });

  it('keeps at most 10 devices per person (the oldest goes)', async () => {
    const t = await setup();
    const r = createRepo(t.db, t.userId);
    for (let i = 0; i < 12; i++) {
      r.savePushSubscription({ endpoint: EP(`d${i}`), p256dh: 'p', auth: 'a' });
      t.db.prepare("UPDATE push_subscriptions SET created_at = datetime('2026-01-01', ?) WHERE endpoint = ?").run(`+${i} minutes`, EP(`d${i}`));
    }
    expect(t.endpoints(t.userId)).toHaveLength(10);
    expect(t.endpoints(t.userId)).not.toContain(EP('d0'));
    expect(t.endpoints(t.userId)).not.toContain(EP('d1'));
  });

  it('POST /push/test goes only to the caller\'s own devices', async () => {
    const t = await setup();
    await t.json(t.me, '/push/subscribe', subscription(EP('mine')));
    await t.json(t.sam, '/push/subscribe', subscription(EP('sams')));
    const res = await t.json(t.me, '/push/test', {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: 1, failed: 0 });
    expect(t.sent).toEqual([{ endpoint: EP('mine'), payload: { title: 'Money', body: 'Notifications are on.', url: '/settings', tag: 'test' } }]);
  });

  it('POST /push/test is limited per person (5 per 10 minutes)', async () => {
    const t = await setup();
    await t.json(t.me, '/push/subscribe', subscription(EP('mine')));
    for (let i = 0; i < 5; i++) expect((await t.json(t.me, '/push/test', {})).status).toBe(200);
    const limited = await t.json(t.me, '/push/test', {});
    expect(limited.status).toBe(429);
    expect(limited.body.error).toContain('Too many test notifications');
    expect(t.sent).toHaveLength(5);
    // someone else's limit is their own
    expect((await t.json(t.sam, '/push/test', {})).status).toBe(200);
  });

  it('signing out removes this phone\'s subscription (and only it)', async () => {
    const t = await setup();
    await t.json(t.me, '/push/subscribe', subscription(EP('phone')));
    const other = createRepo(t.db, t.userId);
    other.savePushSubscription({ ...subscription(EP('tablet')).keys, endpoint: EP('tablet') }); // another device of mine
    await t.json(t.sam, '/push/subscribe', subscription(EP('sams')));
    const out = await request(t.app).post('/logout').set('Cookie', t.me.cookie).type('form').send({ _csrf: t.me.token });
    expect(out.status).toBe(302);
    expect(t.endpoints(t.userId)).toEqual([EP('tablet')]);
    expect(t.endpoints(t.samId)).toEqual([EP('sams')]);
  });

  it('signing someone out everywhere (users tool signout/password, clear-sessions) removes their devices', async () => {
    const t = await setup();
    await t.json(t.me, '/push/subscribe', subscription(EP('phone')));
    await t.json(t.sam, '/push/subscribe', subscription(EP('sams')));
    const auth = createAuthRepo(t.db);
    auth.destroyUserSessions(t.userId); // users.ts signout
    expect(t.endpoints(t.userId)).toEqual([]);
    expect(t.endpoints(t.samId)).toEqual([EP('sams')]);
    expect((await t.me.get('/push/key')).status).toBe(302); // and signed out

    const ben = addUser(t.db, 'ben');
    createRepo(t.db, ben).savePushSubscription({ ...subscription(EP('bens')).keys, endpoint: EP('bens') });
    auth.setPasswordHash(ben, 'x'); // users.ts password
    expect(t.endpoints(ben)).toEqual([]);
    expect(t.endpoints(t.samId)).toEqual([EP('sams')]);
    auth.clearSessions(); // clear-sessions: everyone
    expect(t.db.prepare('SELECT COUNT(*) FROM push_subscriptions').pluck().get()).toBe(0);
  });

  it('a saved entry that crosses 80 % of a budget pushes right away, once', async () => {
    const t = await setup();
    await t.json(t.me, '/push/subscribe', subscription(EP('mine')));
    const r = createRepo(t.db, t.userId);
    const groceries = r.listCategories({ kind: 'expense' }).find((c) => c.name === 'Groceries')!.id;
    r.setBudget(groceries, '2026-12', 10_000);
    const add = (amount: string) => t.me.post('/entries', { type: 'expense', amount, date: '2026-12-22', categoryId: String(groceries), note: '' });
    expect((await add('70')).status).toBe(303);
    await t.notifier.idle();
    expect(t.sent).toEqual([]);
    await add('15');
    await t.notifier.idle();
    expect(t.sent.map((s) => s.payload.body)).toEqual(["Groceries has reached 85% of this month's budget."]);
    await add('1');
    await t.notifier.idle();
    expect(t.sent).toHaveLength(1);
  });
});

describe('/sw.js', () => {
  it('is served to anyone with no-cache and a JavaScript type', async () => {
    const t = await setup();
    const res = await request(t.app).get('/sw.js');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['content-type']).toMatch(/^text\/javascript/);
    expect(res.text).toContain("addEventListener('push'");
    // the only fetch handler is the offline page's (tests/offline.test.ts)
    expect(res.text).toContain("addEventListener('pushsubscriptionchange'");
  });

  it('the status-bar badge is a white glyph on transparent (Android uses only its alpha)', async () => {
    const t = await setup();
    const sw = (await request(t.app).get('/sw.js')).text;
    expect(sw).toContain("const BADGE = '/badge-96.png'");
    expect(sw).toContain('badge: BADGE');
    const res = await request(t.app).get('/badge-96.png').buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    // decode the alpha channel: mostly transparent, some opaque, every pixel white
    const png = res.body as Buffer;
    expect(png.readUInt32BE(16)).toBe(96);
    expect(png[25]).toBe(6); // RGBA
    const idat: Buffer[] = [];
    for (let o = 8; o < png.length;) {
      const len = png.readUInt32BE(o);
      if (png.toString('ascii', o + 4, o + 8) === 'IDAT') idat.push(png.subarray(o + 8, o + 8 + len));
      o += 12 + len;
    }
    const raw = inflateSync(Buffer.concat(idat));
    let clear = 0;
    let solid = 0;
    for (let y = 0; y < 96; y++) {
      expect(raw[y * 385]).toBe(0); // no filter: plain rows
      for (let x = 0; x < 96; x++) {
        const i = y * 385 + 1 + x * 4;
        expect([raw[i], raw[i + 1], raw[i + 2]]).toEqual([255, 255, 255]);
        if (raw[i + 3] === 0) clear++;
        if (raw[i + 3]! > 200) solid++;
      }
    }
    expect(clear).toBeGreaterThan(5000);
    expect(solid).toBeGreaterThan(800);
  });
});

describe('app.js: keeping this phone\'s subscription right', () => {
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

  it('signed-in pages ask for a sync; the login page does not', async () => {
    const t = await setup();
    expect((await t.me.get('/')).text).toMatch(/<body [^>]*data-push-sync[ >]/);
    expect((await request(t.app).get('/login')).text).not.toContain('data-push-sync');
  });

  it('replaces a subscription made with another server key, re-checks when the app comes back, and unsubscribes on sign-out', () => {
    expect(js).toContain('sub.options && sub.options.applicationServerKey'); // compared byte for byte with /push/key
    expect(js).toMatch(/if \(sub && !madeWith\(sub, key\)\)/);
    expect(js).toContain("document.addEventListener('visibilitychange'");
    expect(js).toContain("form.getAttribute('action') !== '/logout'");
    expect(js).toContain('err.status === 429');
  });
});

describe('settings → notifications', () => {
  const checked = (html: string, name: string) => new RegExp(`name="${name}" value="1" checked`).test(html);

  it('shows the section with the defaults', async () => {
    const t = await setup();
    const page = (await t.me.get('/settings')).text;
    expect(page).toContain('id="notifications"');
    expect(page).toContain('data-push-on');
    expect(page).toContain('Site settings');
    expect(checked(page, 'remind')).toBe(true);
    expect(checked(page, 'budget')).toBe(true);
    expect(checked(page, 'goals')).toBe(true);
    expect(checked(page, 'recap')).toBe(true);
    expect(checked(page, 'recurring')).toBe(false);
    expect(checked(page, 'due')).toBe(true);
    expect(page).toContain('Card and loan payments');
    expect(page).toMatch(/<option value="20" selected>8 PM<\/option>/);
  });

  it('saves each person\'s own choices', async () => {
    const t = await setup();
    const res = await t.me.post('/settings/notifications', { remind: '1', remindHour: '7', recurring: '1' });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/settings?saved=notify#notifications');
    expect(createRepo(t.db, t.userId).notifySettings()).toEqual({ remindHour: 7, budget: false, goals: false, recap: false, recurring: true, due: false });
    expect(createRepo(t.db, t.samId).notifySettings()).toEqual(DEFAULT_NOTIFY);
    const page = (await t.me.get('/settings?saved=notify')).text;
    expect(page).toMatch(/<option value="7" selected>7 AM<\/option>/);
    expect(checked(page, 'recurring')).toBe(true);
    expect(checked(page, 'budget')).toBe(false);
    expect(checked(page, 'due')).toBe(false);

    // reminder off keeps no hour
    await t.me.post('/settings/notifications', { remindHour: '7', budget: '1', due: '1' });
    expect(createRepo(t.db, t.userId).notifySettings()).toMatchObject({ remindHour: null, budget: true, due: true });
    expect(checked((await t.me.get('/settings')).text, 'remind')).toBe(false);
  });

  it('refuses bad input and changes nothing', async () => {
    const t = await setup();
    const bodies: Array<Record<string, string>> = [
      { remind: '1', remindHour: '24' },
      { remind: '1', remindHour: '-1' },
      { remind: '1', remindHour: 'x' },
      { remind: '1' },
      { remind: 'yes', remindHour: '8' },
      { remindHour: '8', budget: 'on' },
      { remindHour: '8', due: 'on' },
    ];
    for (const body of bodies) {
      const res = await t.me.post('/settings/notifications', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.text).toContain('Pick an hour from the list.');
    }
    expect(createRepo(t.db, t.userId).notifySettings()).toEqual(DEFAULT_NOTIFY);
  });
});
