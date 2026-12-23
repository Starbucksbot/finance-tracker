import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_PLAINTEXT,
  b64url,
  encryptPayload,
  generateVapidKeys,
  isAllowedEndpoint,
  sendPush,
  vapidAuthorization,
  vapidJwt,
  vapidKeysValid,
  type PushSubscription,
  type Vapid,
} from '../src/webpush.js';

// RFC 8291 §5 example.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_' +
    'yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

function ecdhFrom(privateKey: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(b64url.decode(privateKey));
  return ecdh;
}

const hmac = (key: Uint8Array, data: Uint8Array) => createHmac('sha256', key).update(data).digest();
const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: string | Buffer, len: number) =>
  hmac(hmac(salt, ikm), Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, len);

/** Independent receiver side (what the browser does), written from the RFCs. */
function decrypt(body: Buffer, uaPrivate: string, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  expect(record.length).toBeLessThanOrEqual(rs);
  const ua = ecdhFrom(uaPrivate);
  const secret = ua.computeSecret(asPublic);
  const ikm = hkdf(
    authSecret,
    secret,
    Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]),
    32,
  );
  const cek = hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  // Last record: strip trailing zero padding, then the 0x02 delimiter.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end);
}

describe('aes128gcm encryption', () => {
  it('matches the RFC 8291 §5 example byte for byte', () => {
    const body = encryptPayload({
      plaintext: Buffer.from(RFC.plaintext),
      uaPublic: b64url.decode(RFC.uaPublic),
      authSecret: b64url.decode(RFC.auth),
      salt: b64url.decode(RFC.salt),
      ephemeral: ecdhFrom(RFC.asPrivate),
    });
    expect(b64url.encode(body)).toBe(RFC.body);
    expect(b64url.encode(body.subarray(21, 86))).toBe(RFC.asPublic);
  });

  it('the test decryptor reads the RFC body', () => {
    const out = decrypt(b64url.decode(RFC.body), RFC.uaPrivate, b64url.decode(RFC.auth));
    expect(out.toString()).toBe(RFC.plaintext);
  });

  it('round-trips with a random salt and ephemeral key', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = Buffer.from('0123456789abcdef');
    const plaintext = Buffer.from(JSON.stringify({ title: 'Hi', body: 'é ✓', url: '/add' }));
    const a = encryptPayload({ plaintext, uaPublic: ua.getPublicKey(), authSecret: auth });
    const b = encryptPayload({ plaintext, uaPublic: ua.getPublicKey(), authSecret: auth });
    expect(a.equals(b)).toBe(false);
    expect(a.readUInt32BE(16)).toBe(4096);
    expect(a[20]).toBe(65);
    expect(a.length).toBe(86 + plaintext.length + 1 + 16);
    const priv = b64url.encode(ua.getPrivateKey());
    expect(decrypt(a, priv, auth).equals(plaintext)).toBe(true);
    expect(decrypt(b, priv, auth).equals(plaintext)).toBe(true);
  });

  it('refuses a plaintext that does not fit one record', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const args = { uaPublic: ua.getPublicKey(), authSecret: Buffer.alloc(16, 1) };
    expect(() => encryptPayload({ ...args, plaintext: Buffer.alloc(MAX_PLAINTEXT) })).not.toThrow();
    expect(() => encryptPayload({ ...args, plaintext: Buffer.alloc(MAX_PLAINTEXT + 1) })).toThrow();
  });
});

describe('VAPID', () => {
  const keys = generateVapidKeys();
  const vapid: Vapid = { ...keys, subject: 'https://finance.example.ts.net:10000' };

  function parts(jwt: string) {
    const [h, c, s] = jwt.split('.');
    if (!h || !c || !s) throw new Error('not a JWT');
    return {
      header: JSON.parse(b64url.decode(h).toString()) as Record<string, unknown>,
      claims: JSON.parse(b64url.decode(c).toString()) as Record<string, unknown>,
      input: `${h}.${c}`,
      sig: b64url.decode(s),
    };
  }

  function publicKeyObject(publicKey: string) {
    const pt = b64url.decode(publicKey);
    return createPublicKey({
      format: 'jwk',
      key: { kty: 'EC', crv: 'P-256', x: b64url.encode(pt.subarray(1, 33)), y: b64url.encode(pt.subarray(33)) },
    });
  }

  it('generates a 65-byte uncompressed public key and a 32-byte private key that match', () => {
    expect(b64url.decode(keys.publicKey)).toHaveLength(65);
    expect(b64url.decode(keys.publicKey)[0]).toBe(0x04);
    expect(b64url.decode(keys.privateKey)).toHaveLength(32);
    expect(vapidKeysValid(keys)).toBe(true);
    const other = generateVapidKeys();
    expect(other.publicKey).not.toBe(keys.publicKey);
    expect(vapidKeysValid({ publicKey: other.publicKey, privateKey: keys.privateKey })).toBe(false);
    expect(vapidKeysValid({ publicKey: 'nope', privateKey: keys.privateKey })).toBe(false);
  });

  it('signs an ES256 JWT that verifies with the public key, with aud, exp and sub', () => {
    const now = new Date('2026-12-22T10:00:00Z');
    const jwt = vapidJwt('https://fcm.googleapis.com', vapid, now);
    const { header, claims, input, sig } = parts(jwt);
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(claims).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: now.getTime() / 1000 + 12 * 3600,
      sub: 'https://finance.example.ts.net:10000',
    });
    expect(sig).toHaveLength(64);
    const pub = publicKeyObject(keys.publicKey);
    expect(verify('sha256', Buffer.from(input), { key: pub, dsaEncoding: 'ieee-p1363' }, sig)).toBe(true);
    const tampered = Buffer.from(input.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')));
    expect(verify('sha256', tampered, { key: pub, dsaEncoding: 'ieee-p1363' }, sig)).toBe(false);
  });

  it('builds the Authorization header with the endpoint origin as aud', () => {
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc:def', vapid);
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(m?.[2]).toBe(keys.publicKey);
    expect(parts(m?.[1] ?? '').claims['aud']).toBe('https://fcm.googleapis.com');
  });
});

describe('endpoint allowlist', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:APA91b',
    'https://FCM.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com:443/fcm/send/x',
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://foo.push.services.mozilla.com/x',
    'https://wns2-par02p.notify.windows.com/w/?token=x',
    'https://web.push.apple.com/QGx',
    'https://api.push.apple.com/x',
  ])('accepts %s', (url) => {
    expect(isAllowedEndpoint(url)).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com:8443/fcm/send/x',
    'https://user:pw@fcm.googleapis.com/fcm/send/x',
    'https://user@fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com.evil.com/x',
    'https://evilfcm.googleapis.com/x',
    'https://fcm.googleapis.com./x',
    'https://notify.windows.com/x',
    'https://push.services.mozilla.com/x',
    'https://evilpush.apple.com/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://142.250.1.1/x',
    'ftp://fcm.googleapis.com/x',
    'javascript:alert(1)',
    'not a url',
    '',
    `https://fcm.googleapis.com/${'a'.repeat(3000)}`,
  ])('rejects %s', (url) => {
    expect(isAllowedEndpoint(url)).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(isAllowedEndpoint(undefined)).toBe(false);
    expect(isAllowedEndpoint(42)).toBe(false);
  });
});

describe('sendPush', () => {
  const vapid: Vapid = { ...generateVapidKeys(), subject: 'https://finance.example.ts.net' };
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = Buffer.alloc(16, 7);
  const sub: PushSubscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    keys: { p256dh: b64url.encode(ua.getPublicKey()), auth: b64url.encode(auth) },
  };

  type Call = { url: string; init: { method: string; headers: Record<string, string>; body: Uint8Array } };
  function fakeFetch(status: number) {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init: Call['init'] & { signal: AbortSignal }) => {
      calls.push({ url, init });
      return { status };
    };
    return { calls, fetchImpl };
  }

  it('posts an encrypted body with the right headers and returns ok', async () => {
    const { calls, fetchImpl } = fakeFetch(201);
    const payload = { title: 'Notifications are on', body: 'Test', url: '/settings' };
    const res = await sendPush(sub, payload, { vapid, ttl: 3600, urgency: 'high', topic: 'test', fetchImpl });
    expect(res).toBe('ok');
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error('no call');
    expect(call.url).toBe(sub.endpoint);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toMatchObject({
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high',
      Topic: 'test',
    });
    expect(call.init.headers['Authorization']).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    const plain = decrypt(Buffer.from(call.init.body), b64url.encode(ua.getPrivateKey()), auth);
    expect(JSON.parse(plain.toString())).toEqual(payload);
  });

  it.each([
    [200, 'ok'],
    [201, 'ok'],
    [404, 'gone'],
    [410, 'gone'],
    [400, 'error'],
    [403, 'error'],
    [413, 'error'],
    [429, 'error'],
    [500, 'error'],
    [503, 'error'],
  ] as const)('maps status %i to %s', async (status, expected) => {
    const { fetchImpl } = fakeFetch(status);
    expect(await sendPush(sub, { t: 1 }, { vapid, ttl: 60, fetchImpl })).toBe(expected);
  });

  it('returns error on a network failure without throwing', async () => {
    const fetchImpl = async () => {
      throw new TypeError('fetch failed');
    };
    const logs: string[] = [];
    expect(await sendPush(sub, {}, { vapid, ttl: 60, fetchImpl, log: (m) => logs.push(m) })).toBe('error');
    expect(logs.join()).toContain('TypeError');
  });

  it('times out, aborts the request and returns error', async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl = (_url: string, init: { signal: AbortSignal }) => {
      signal = init.signal;
      return new Promise<{ status: number }>(() => {});
    };
    const started = Date.now();
    expect(await sendPush(sub, {}, { vapid, ttl: 60, fetchImpl, timeoutMs: 30 })).toBe('error');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(signal?.aborted).toBe(true);
  });

  it('refuses disallowed endpoints and bad keys without calling fetch', async () => {
    const { calls, fetchImpl } = fakeFetch(201);
    const opts = { vapid, ttl: 60, fetchImpl };
    expect(await sendPush({ ...sub, endpoint: 'https://127.0.0.1/x' }, {}, opts)).toBe('error');
    expect(await sendPush({ ...sub, keys: { ...sub.keys, p256dh: 'abc' } }, {}, opts)).toBe('error');
    expect(await sendPush({ ...sub, keys: { ...sub.keys, auth: 'abc' } }, {}, opts)).toBe('error');
    expect(await sendPush({ ...sub, keys: { ...sub.keys, p256dh: b64url.encode(Buffer.alloc(65, 4)) } }, {}, opts)).toBe(
      'error',
    );
    expect(await sendPush(null as unknown as PushSubscription, {}, opts)).toBe('error');
    expect(await sendPush(sub, {}, { ...opts, topic: 'has spaces' })).toBe('error');
    expect(await sendPush(sub, { big: 'x'.repeat(4000) }, opts)).toBe('error');
    expect(calls).toHaveLength(0);
  });

  it('keeps the whole body within 4096 bytes at the largest allowed payload', async () => {
    const { calls, fetchImpl } = fakeFetch(201);
    // JSON string of n chars = n + 2 bytes with the quotes.
    const res = await sendPush(sub, 'x'.repeat(MAX_PLAINTEXT - 86 - 2), { vapid, ttl: 60, fetchImpl });
    expect(res).toBe('ok');
    expect(calls[0]?.init.body.length).toBe(4096);
  });
});
