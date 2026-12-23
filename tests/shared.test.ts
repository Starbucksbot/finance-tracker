import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { createAuthRepo, createHouseholdRepo, createRepo, type Repo } from '../src/db/repo.js';
import { addUser, makeApp, signInAs } from './helpers.js';

const TODAY = '2026-12-22';

function repos() {
  const db = openDb(':memory:');
  const auth = createAuthRepo(db);
  const mk = (username: string, displayName: string): number => {
    const r = auth.createUser({ username, displayName, passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    return r.id;
  };
  const aId = mk('ann', 'Ann');
  const bId = mk('ben', 'Ben');
  return { db, aId, bId, a: createRepo(db, aId), b: createRepo(db, bId), hh: createHouseholdRepo(db) };
}

function acct(r: Repo, name: string, kind: 'savings' | 'investment' | 'checking', openingCents: number): number {
  const res = r.createAccount({ name, kind, openingCents }, '2026-12-01');
  if (!res.ok) throw new Error(`createAccount: ${res.error}`);
  return res.id;
}

function goal(hh: ReturnType<typeof createHouseholdRepo>, by: number, name: string, targetCents: number, accountId: number | null = null): number {
  const r = hh.create(by, { name, targetCents, byMonth: null }, accountId);
  if (!r.ok) throw new Error(`create: ${r.error}`);
  return r.id;
}

describe('household repo', () => {
  it('totals every member\'s linked account; each viewer sees only their own account', () => {
    const { a, b, aId, bId, hh } = repos();
    const aSav = acct(a, 'Ann HYSA', 'savings', 30_000);
    const bInv = acct(b, 'Ben Brokerage', 'investment', 20_000);
    const id = goal(hh, aId, 'Roof', 100_000, aSav);
    expect(hh.join(bId, id, bInv)).toBe('ok');

    const seenByA = hh.get(aId, id, TODAY)!;
    expect(seenByA).toMatchObject({ name: 'Roof', targetCents: 100_000, totalCents: 50_000, pct: 0.5, isCreator: true });
    expect(seenByA.members).toEqual(['Ann', 'Ben']);
    expect(seenByA.mine).toEqual({ accountId: aSav, accountName: 'Ann HYSA', balanceCents: 30_000 });

    const seenByB = hh.get(bId, id, TODAY)!;
    expect(seenByB.isCreator).toBe(false);
    expect(seenByB.mine).toEqual({ accountId: bInv, accountName: 'Ben Brokerage', balanceCents: 20_000 });
    expect(JSON.stringify(hh.list(bId, TODAY))).not.toContain('Ann HYSA');
    expect(JSON.stringify(hh.list(bId, TODAY))).not.toContain('30000');

    // deposits move the total
    a.recordDeposit({ accountId: aSav, amountCents: 25_000, date: '2026-12-10' }, TODAY);
    expect(hh.get(bId, id, TODAY)!.totalCents).toBe(75_000);
    // future-dated money isn't counted yet
    a.recordDeposit({ accountId: aSav, amountCents: 1_000, date: '2026-12-30' }, TODAY);
    expect(hh.get(bId, id, TODAY)!.totalCents).toBe(75_000);
  });

  it('joining needs one of your own open savings/investment accounts', () => {
    const { db, a, b, aId, bId, hh } = repos();
    const aSav = acct(a, 'Ann HYSA', 'savings', 30_000);
    const bChk = acct(b, 'Ben Checking', 'checking', 5_000);
    const bSav = acct(b, 'Ben Save', 'savings', 1_000);
    const id = goal(hh, aId, 'Roof', 100_000);
    expect(hh.join(bId, id, aSav)).toBe('bad_account'); // someone else's
    expect(hh.join(bId, id, bChk)).toBe('bad_account'); // not savings/investment
    expect(hh.join(bId, id, 999)).toBe('bad_account');
    b.setAccountArchived(bSav, true);
    expect(hh.join(bId, id, bSav)).toBe('bad_account'); // hidden
    expect(db.prepare('SELECT COUNT(*) FROM household_members').pluck().get()).toBe(0);
    expect(hh.join(bId, 999, bSav)).toBe('not_found');
    // creating with someone else's account is refused and creates nothing
    expect(hh.create(bId, { name: 'Car', targetCents: 1_000, byMonth: null }, aSav)).toEqual({ ok: false, error: 'bad_account' });
    expect(hh.list(bId, TODAY).map((g) => g.name)).toEqual(['Roof']);
  });

  it('switching accounts keeps one membership; leaving drops the share', () => {
    const { a, b, aId, bId, hh } = repos();
    const aSav = acct(a, 'A1', 'savings', 30_000);
    const b1 = acct(b, 'B1', 'savings', 10_000);
    const b2 = acct(b, 'B2', 'investment', 40_000);
    const id = goal(hh, aId, 'Roof', 100_000, aSav);
    expect(hh.join(bId, id, b1)).toBe('ok');
    expect(hh.get(aId, id, TODAY)!.totalCents).toBe(40_000);
    expect(hh.join(bId, id, b2)).toBe('ok');
    expect(hh.get(aId, id, TODAY)!.totalCents).toBe(70_000);
    expect(hh.get(aId, id, TODAY)!.members).toEqual(['Ann', 'Ben']);
    expect(hh.leave(bId, id)).toBe(true);
    expect(hh.leave(bId, id)).toBe(false);
    const g = hh.get(aId, id, TODAY)!;
    expect(g.totalCents).toBe(30_000);
    expect(g.members).toEqual(['Ann']);
    expect(hh.get(bId, id, TODAY)!.mine).toBeNull();
  });

  it('only the creator renames or archives; archived goals are hidden', () => {
    const { a, aId, bId, hh } = repos();
    acct(a, 'A1', 'savings', 1);
    const id = goal(hh, aId, 'Roof', 100_000);
    goal(hh, bId, 'Car', 5_000);
    expect(hh.update(bId, id, { name: 'Mine now', targetCents: 1, byMonth: null })).toBe('forbidden');
    expect(hh.archive(bId, id)).toBe('forbidden');
    expect(hh.update(aId, id, { name: 'car', targetCents: 1, byMonth: null })).toBe('duplicate');
    expect(hh.update(aId, id, { name: 'x', targetCents: 0, byMonth: null })).toBe('invalid');
    expect(hh.update(aId, id, { name: 'New roof', targetCents: 200_000, byMonth: '2027-06' })).toBe('ok');
    expect(hh.get(bId, id, TODAY)).toMatchObject({ name: 'New roof', targetCents: 200_000, byMonth: '2027-06' });
    expect(hh.archive(aId, id)).toBe('ok');
    expect(hh.get(aId, id, TODAY)).toBeUndefined();
    expect(hh.list(bId, TODAY).map((g) => g.name)).toEqual(['Car']);
    expect(hh.archive(aId, id)).toBe('not_found');
    expect(hh.update(aId, id, { name: 'Back', targetCents: 1, byMonth: null })).toBe('not_found');
  });

  it('validates names, targets and months; names are unique in any case', () => {
    const { aId, hh } = repos();
    expect(hh.create(aId, { name: '', targetCents: 1, byMonth: null })).toEqual({ ok: false, error: 'invalid' });
    expect(hh.create(aId, { name: 'x'.repeat(61), targetCents: 1, byMonth: null })).toEqual({ ok: false, error: 'invalid' });
    expect(hh.create(aId, { name: 'A', targetCents: 0, byMonth: null })).toEqual({ ok: false, error: 'invalid' });
    expect(hh.create(aId, { name: 'A', targetCents: 100_000_000_001, byMonth: null })).toEqual({ ok: false, error: 'invalid' });
    expect(hh.create(aId, { name: 'A', targetCents: 1, byMonth: '2027' })).toEqual({ ok: false, error: 'invalid' });
    const trip = goal(hh, aId, 'Trip', 1);
    expect(hh.create(aId, { name: 'TRIP', targetCents: 1, byMonth: null })).toEqual({ ok: false, error: 'duplicate' });
    // a removed goal's name can be used again
    expect(hh.archive(aId, trip)).toBe('ok');
    const again = hh.create(aId, { name: 'trip', targetCents: 5, byMonth: null });
    expect(again.ok).toBe(true);
    expect(hh.create(aId, { name: 'Trip', targetCents: 1, byMonth: null })).toEqual({ ok: false, error: 'duplicate' });
  });

  it('hh-<id>-<pct> badges for every member through checkBadges; none for non-members', () => {
    const { db, a, b, aId, bId, hh } = repos();
    const auth = createAuthRepo(db);
    const c = auth.createUser({ username: 'cal', displayName: 'Cal', passwordHash: 'h' });
    if (!c.ok) throw new Error('dup');
    const cal = createRepo(db, c.id);
    const aSav = acct(a, 'A1', 'savings', 30_000);
    const bInv = acct(b, 'B1', 'investment', 30_000);
    const id = goal(hh, aId, 'Roof', 100_000, aSav);
    hh.join(bId, id, bInv);
    expect(a.checkBadges(TODAY)).toEqual([`hh-${id}-25`, `hh-${id}-50`]);
    expect(b.checkBadges(TODAY)).toEqual([`hh-${id}-25`, `hh-${id}-50`]);
    expect(cal.checkBadges(TODAY)).toEqual([]);
    expect(b.checkBadges(TODAY)).toEqual([]); // idempotent
    a.recordDeposit({ accountId: aSav, amountCents: 40_000, date: TODAY }, TODAY);
    expect(b.checkBadges(TODAY)).toEqual([`hh-${id}-75`, `hh-${id}-100`]);
    expect(b.takeMilestones()).toEqual([`hh-${id}-25`, `hh-${id}-50`, `hh-${id}-75`, `hh-${id}-100`]);
  });
});

// ---------- pages ----------

async function household() {
  const ctx = makeApp({ TZ: 'UTC' }, undefined, () => Date.parse('2026-12-22T15:00:00Z'));
  addUser(ctx.db, 'ben', 'ben-password-1', 'Ben');
  const bId = ctx.db.prepare("SELECT id FROM users WHERE username = 'ben'").pluck().get() as number;
  const ann = await signInAs(ctx, 'me', 'correct horse battery');
  const ben = await signInAs(ctx, 'ben', 'ben-password-1');
  const annRepo = createRepo(ctx.db, ctx.userId);
  const benRepo = createRepo(ctx.db, bId);
  // Ann's private account: a name, a balance and an entry note that must never reach Ben.
  const secret = acct(annRepo, 'Secret Stash', 'savings', 100_000);
  annRepo.recordDeposit({ accountId: secret, amountCents: 23_456, date: '2026-12-05', note: 'Bonus from work' }, TODAY);
  const benSav = acct(benRepo, 'Ben Rainy Day', 'savings', 50_000);
  return { ...ctx, ann, ben, annRepo, benRepo, secret, benSav, bId };
}

const goalId = (db: ReturnType<typeof openDb>, name: string): number =>
  db.prepare('SELECT id FROM household_goals WHERE name = ?').pluck().get(name) as number;

describe('shared goal pages', () => {
  it('another member\'s account name, balance and entries never appear in any response', async () => {
    const h = await household();
    // Ann starts it with her account; Ben joins with his.
    let res = await h.ann.post('/savings/shared', { name: 'Vacation', target: '5000', byMonth: '2027-08', accountId: String(h.secret) });
    expect(res.status).toBe(303);
    const id = goalId(h.db, 'Vacation');
    res = await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.benSav) }, true);
    expect(res.status).toBe(200);

    // Ann sees her own account and balance ($1,234.56) on her own pages (control).
    const annSheet = (await h.ann.get(`/savings/shared/${id}`, true)).text;
    expect(annSheet).toContain('Secret Stash');
    expect(annSheet).toContain('$1,234.56');
    expect(annSheet).toContain('$1,734.56'); // the total

    const pages = [
      '/savings',
      `/savings/shared/${id}`,
      `/savings/shared/${id}/join`,
      '/savings/shared/new',
      '/',
      '/progress',
    ];
    for (const url of pages) {
      for (const htmx of [false, true]) {
        const r = await h.ben.get(url, htmx);
        expect(r.status, url).toBe(200);
        expect(r.text, url).not.toContain('Secret Stash');
        expect(r.text, url).not.toContain('1,234.56');
        expect(r.text, url).not.toContain('Bonus from work');
        expect(r.text, url).not.toContain(`<option value="${h.secret}"`);
      }
    }
    // Ben sees the total, the names and his own account.
    const benSheet = (await h.ben.get(`/savings/shared/${id}`, true)).text;
    expect(benSheet).toContain('$1,734.56');
    expect(benSheet).toContain('Ben Rainy Day');
    expect(benSheet).toContain('Ben, me'); // member display names
    // and the refreshed Savings view after his own POSTs carries nothing of Ann's either
    const after = await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.benSav) }, true);
    expect(after.text).not.toContain('Secret Stash');
    expect(after.text).not.toContain('1,234.56');
    // Ann's account page is still hers alone
    expect((await h.ben.get(`/savings/accounts/${h.secret}`)).status).toBe(404);
  });

  it('the join sheet says plainly what others can see', async () => {
    const h = await household();
    const id = (() => {
      const r = createHouseholdRepo(h.db).create(h.userId, { name: 'House', targetCents: 1_000_000, byMonth: null });
      if (!r.ok) throw new Error('create');
      return r.id;
    })();
    const sheet = (await h.ben.get(`/savings/shared/${id}/join`, true)).text;
    expect(sheet).toContain("Everyone signed in to this app sees the goal's total, not only the people in it.");
    expect(sheet).toContain("While you're the only one in it, that total is your account's balance");
    expect(sheet).toContain("With two people in it, each can work out the other's share.");
    expect(sheet).toContain('Ben Rainy Day');
    expect((await h.ben.get('/savings/shared/new', true)).text).toContain("Everyone signed in to this app sees the goal's total");
  });

  it('a one-person goal\'s total (their exact balance) is not shown to anyone else', async () => {
    const h = await household();
    // Ann starts it and joins with her account at once: the total is her balance, $1,234.56
    expect((await h.ann.post('/savings/shared', { name: 'Vacation', target: '10000', byMonth: '', accountId: String(h.secret) })).status).toBe(303);
    const id = goalId(h.db, 'Vacation');
    for (const url of ['/savings', `/savings/shared/${id}`]) {
      for (const htmx of [false, true]) {
        const r = await h.ben.get(url, htmx);
        expect(r.status, url).toBe(200);
        expect(r.text, url).not.toContain('1,234.56');
        expect(r.text, url).toContain('$10,000.00'); // the goal itself is still listed
      }
    }
    expect((await h.ben.get(`/savings/shared/${id}`, true)).text).toContain('The total shows once two people are in');
    const hh = createHouseholdRepo(h.db);
    expect(hh.get(h.bId, id, TODAY)).toMatchObject({ totalCents: 0, pct: 0, totalHidden: true });
    // Ann, in it, sees her own total
    expect(hh.get(h.userId, id, TODAY)).toMatchObject({ totalCents: 123_456, totalHidden: false });
    expect((await h.ann.get(`/savings/shared/${id}`, true)).text).toContain('$1,234.56');
    // once Ben joins, the total is shared
    expect(hh.join(h.bId, id, h.benSav)).toBe('ok');
    expect(hh.get(h.bId, id, TODAY)).toMatchObject({ totalCents: 173_456, totalHidden: false });
  });

  it('joining with someone else\'s account is refused', async () => {
    const h = await household();
    const id = goal(createHouseholdRepo(h.db), h.userId, 'House', 1_000_000, h.secret);
    let res = await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.secret) }, true);
    expect(res.status).toBe(400);
    expect(res.text).toContain('Pick one of your savings or investment accounts.');
    expect(res.text).not.toContain('Secret Stash');
    res = await h.ben.post(`/savings/shared/${id}/join`, { accountId: 'abc' });
    expect(res.status).toBe(400);
    // nor when starting a goal
    res = await h.ben.post('/savings/shared', { name: 'Sneaky', target: '100', byMonth: '', accountId: String(h.secret) });
    expect(res.status).toBe(400);
    expect(h.db.prepare("SELECT COUNT(*) FROM household_goals WHERE name = 'Sneaky'").pluck().get()).toBe(0);
    expect(h.db.prepare('SELECT user_id FROM household_members WHERE goal_id = ?').pluck().all(id)).toEqual([h.userId]);
  });

  it('only the creator can rename or archive', async () => {
    const h = await household();
    const id = goal(createHouseholdRepo(h.db), h.userId, 'House', 1_000_000);
    expect((await h.ben.get(`/savings/shared/${id}/edit`)).status).toBe(403);
    expect((await h.ben.post(`/savings/shared/${id}`, { name: 'Bens', target: '1', byMonth: '' })).status).toBe(403);
    expect((await h.ben.post(`/savings/shared/${id}/archive`, {})).status).toBe(403);
    expect(h.db.prepare('SELECT name, archived FROM household_goals WHERE id = ?').get(id)).toEqual({ name: 'House', archived: 0 });
    expect((await h.ben.get(`/savings/shared/${id}`, true)).text).not.toContain(`/savings/shared/${id}/edit`);

    expect((await h.ann.get(`/savings/shared/${id}`, true)).text).toContain(`/savings/shared/${id}/edit`);
    expect((await h.ann.get(`/savings/shared/${id}/edit`)).status).toBe(200);
    expect((await h.ann.post(`/savings/shared/${id}`, { name: 'Bigger house', target: '20,000', byMonth: '2028-01' })).status).toBe(303);
    expect(h.db.prepare('SELECT name, target_cents AS t, by_month AS m FROM household_goals WHERE id = ?').get(id))
      .toEqual({ name: 'Bigger house', t: 2_000_000, m: '2028-01' });
  });

  it('leaving drops your share from the total', async () => {
    const h = await household();
    const id = goal(createHouseholdRepo(h.db), h.userId, 'House', 1_000_000, h.secret);
    await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.benSav) });
    expect((await h.ann.get('/savings')).text).toContain('$1,734.56 of $10,000.00');
    const res = await h.ben.post(`/savings/shared/${id}/leave`, {}, true);
    expect(res.status).toBe(200);
    expect(res.headers['hx-trigger']).toBe('closeSheet');
    expect((await h.ann.get('/savings')).text).toContain('$1,234.56 of $10,000.00');
    expect((await h.ben.get(`/savings/shared/${id}`, true)).text).toContain('Join with one of your accounts');
  });

  it('archived goals are hidden from everyone', async () => {
    const h = await household();
    const id = goal(createHouseholdRepo(h.db), h.userId, 'Old plan', 1_000_000, h.secret);
    await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.benSav) });
    expect((await h.ben.get('/savings')).text).toContain('Old plan');
    expect((await h.ann.post(`/savings/shared/${id}/archive`, {})).status).toBe(303);
    expect((await h.ben.get('/savings')).text).not.toContain('Old plan');
    expect((await h.ann.get('/savings')).text).not.toContain('Old plan');
    expect((await h.ben.get(`/savings/shared/${id}`)).status).toBe(404);
    expect((await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.benSav) })).status).toBe(404);
  });

  it('bad input is a 400 with the form again', async () => {
    const h = await household();
    for (const bad of [
      { name: '', target: '100', byMonth: '', accountId: '' },
      { name: 'x'.repeat(61), target: '100', byMonth: '', accountId: '' },
      { name: 'Ok', target: '0', byMonth: '', accountId: '' },
      { name: 'Ok', target: 'abc', byMonth: '', accountId: '' },
      { name: 'Ok', target: '100', byMonth: '2027-13', accountId: '' },
      { name: 'Ok', target: '100', byMonth: '', accountId: '-1' },
    ]) {
      const res = await h.ann.post('/savings/shared', bad, true);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.headers['hx-retarget']).toBe('#sheet-body');
    }
    goal(createHouseholdRepo(h.db), h.userId, 'Trip', 100);
    const dup = await h.ben.post('/savings/shared', { name: 'trip', target: '100', byMonth: '', accountId: '' });
    expect(dup.status).toBe(400);
    expect(dup.text).toContain('There is already a shared goal with that name.');
    expect((await h.ben.get('/savings/shared/abc')).status).toBe(404);
  });

  it('every POST needs the CSRF token', async () => {
    const h = await household();
    const id = goal(createHouseholdRepo(h.db), h.userId, 'House', 1_000_000);
    for (const url of ['/savings/shared', `/savings/shared/${id}`, `/savings/shared/${id}/join`, `/savings/shared/${id}/leave`, `/savings/shared/${id}/archive`]) {
      const res = await request(h.app).post(url).set('Cookie', h.ann.cookie).type('form').send({ name: 'x', target: '1', accountId: String(h.secret) });
      expect(res.status, url).toBe(403);
    }
    expect(h.db.prepare('SELECT COUNT(*) FROM household_members').pluck().get()).toBe(0);
  });

  it('a shared milestone is celebrated once on Savings for each member', async () => {
    const h = await household();
    const id = goal(createHouseholdRepo(h.db), h.userId, 'Halfway', 300_000, h.secret);
    await h.ben.post(`/savings/shared/${id}/join`, { accountId: String(h.benSav) });
    const first = (await h.ben.get('/savings')).text;
    expect(first).toContain('class="celebrate"');
    expect(first).toContain('Halfway · 50%');
    expect((await h.ben.get('/savings')).text).not.toContain('class="celebrate"');
    expect((await h.ann.get('/savings')).text).toContain('Halfway · 50%');
    expect(h.db.prepare("SELECT user_id FROM badges WHERE code = ? ORDER BY user_id").pluck().all(`hh-${id}-50`)).toEqual([h.userId, h.bId]);
  });
});
