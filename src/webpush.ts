// Web Push without a dependency: VAPID (RFC 8292) and aes128gcm payload encryption
// (RFC 8291 on top of RFC 8188), using node:crypto and fetch only.
//
// Key format (what server_keys stores): `publicKey` is the base64url 65-byte uncompressed P-256
// point (0x04‖X‖Y, the same string the browser's pushManager.subscribe wants as
// applicationServerKey); `privateKey` is the base64url 32-byte private scalar (JWK `d`).
import {
  createECDH,
  createHmac,
  createCipheriv,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type ECDH,
} from 'node:crypto';

export interface VapidKeys {
  /** base64url, 65 bytes uncompressed P-256 point. */
  publicKey: string;
  /** base64url, 32 bytes (JWK `d`). */
  privateKey: string;
}

export interface Vapid extends VapidKeys {
  /** The app's own https origin (JWT `sub`), e.g. https://host.example.ts.net:8443. */
  subject: string;
}

export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export type Urgency = 'very-low' | 'low' | 'normal' | 'high';
export type PushResult = 'ok' | 'gone' | 'error';

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal },
) => Promise<{ status: number }>;

export interface SendOptions {
  vapid: Vapid;
  /** Seconds the push service may hold the message. */
  ttl: number;
  urgency?: Urgency;
  /** Replaces an undelivered message with the same topic (≤ 32 base64url chars). */
  topic?: string;
  fetchImpl?: FetchLike;
  /** Default 10 s. */
  timeoutMs?: number;
  log?: (msg: string) => void;
  /** Injectable clock for the JWT. */
  now?: () => Date;
}

const RECORD_SIZE = 4096;
/** salt(16) + rs(4) + idlen(1) + keyid(65). */
const HEADER_LEN = 86;
const TAG_LEN = 16;
/** Largest plaintext that fits one 4096-byte record: rs − tag − 0x02 delimiter. */
export const MAX_PLAINTEXT = RECORD_SIZE - TAG_LEN - 1;
const JWT_TTL_S = 12 * 60 * 60;

export const b64url = {
  encode: (buf: Uint8Array): string => Buffer.from(buf).toString('base64url'),
  decode: (s: string): Buffer => Buffer.from(s, 'base64url'),
};

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Decodes base64url and checks the length; null if it isn't valid. */
function decodeExact(s: string, len: number): Buffer | null {
  if (typeof s !== 'string' || !B64URL_RE.test(s)) return null;
  const buf = b64url.decode(s);
  return buf.length === len ? buf : null;
}

function isUncompressedPoint(buf: Buffer | null): buf is Buffer {
  return buf !== null && buf.length === 65 && buf[0] === 0x04;
}

// ---------------------------------------------------------------- VAPID

/** Fresh VAPID key pair (P-256). */
export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  if (!pub.x || !pub.y || !priv.d) throw new Error('EC key export failed');
  const point = Buffer.concat([Buffer.from([0x04]), b64url.decode(pub.x), b64url.decode(pub.y)]);
  return { publicKey: b64url.encode(point), privateKey: priv.d };
}

/** True when the pair is well-formed and the public key belongs to the private one. */
export function vapidKeysValid(keys: VapidKeys): boolean {
  const pub = decodeExact(keys.publicKey, 65);
  const d = decodeExact(keys.privateKey, 32);
  if (!isUncompressedPoint(pub) || !d) return false;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(d);
    return ecdh.getPublicKey().equals(pub);
  } catch {
    return false;
  }
}

/**
 * ES256 JWT for VAPID: header {typ:'JWT',alg:'ES256'}, claims aud (push service origin),
 * exp (now + 12 h), sub (the app's https origin).
 */
export function vapidJwt(audience: string, keys: Vapid, now: Date = new Date()): string {
  const pub = b64url.decode(keys.publicKey);
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64url.encode(pub.subarray(1, 33)),
      y: b64url.encode(pub.subarray(33, 65)),
      d: keys.privateKey,
    },
  });
  const header = b64url.encode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url.encode(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(now.getTime() / 1000) + JWT_TTL_S,
        sub: keys.subject,
      }),
    ),
  );
  const input = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url.encode(signature)}`;
}

/** The `Authorization` header value: `vapid t=<jwt>, k=<public key>`. */
export function vapidAuthorization(endpoint: string, keys: Vapid, now?: Date): string {
  const audience = new URL(endpoint).origin;
  return `vapid t=${vapidJwt(audience, keys, now)}, k=${keys.publicKey}`;
}

// ---------------------------------------------------------------- Endpoint allowlist

const EXACT_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];
const MAX_ENDPOINT_LEN = 2048;

/**
 * SSRF guard: only https URLs on a known push service's host, with no credentials and the default
 * port. Everything else (http, IPs, localhost, look-alike hosts, explicit odd ports) is refused.
 */
export function isAllowedEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LEN) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  // URL drops ":443" for https, so a non-empty port is always a non-default one.
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') {
    return false;
  }
  const host = url.hostname;
  if (EXACT_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

// ---------------------------------------------------------------- aes128gcm (RFC 8291 / RFC 8188)

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** HKDF-Expand for one block (length ≤ 32), as RFC 8291 uses it. */
function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Buffer {
  const prk = hmac(salt, ikm);
  return hmac(prk, Buffer.concat([info, Buffer.from([0x01])])).subarray(0, length);
}

export interface EncryptInput {
  plaintext: Uint8Array;
  /** Subscription p256dh: 65-byte uncompressed point. */
  uaPublic: Uint8Array;
  /** Subscription auth secret: 16 bytes. */
  authSecret: Uint8Array;
  /** Injected for the RFC test vector; random otherwise. */
  salt?: Uint8Array;
  /** Sender's ephemeral ECDH key pair; injected for the RFC test vector, fresh otherwise. */
  ephemeral?: ECDH;
  recordSize?: number;
}

/**
 * The whole aes128gcm body: header salt(16)‖rs(4)‖idlen(1)=65‖as_public(65), then one record:
 * AES-128-GCM(plaintext‖0x02) with its 16-byte tag. Internal: exported for the test vector.
 */
export function encryptPayload(input: EncryptInput): Buffer {
  const rs = input.recordSize ?? RECORD_SIZE;
  if (input.plaintext.length > rs - TAG_LEN - 1) throw new Error('payload too large');
  const salt = input.salt ?? randomBytes(16);
  if (salt.length !== 16) throw new Error('salt must be 16 bytes');
  const ephemeral = input.ephemeral ?? createECDH('prime256v1');
  if (!input.ephemeral) ephemeral.generateKeys();
  const asPublic = ephemeral.getPublicKey();
  const ecdhSecret = ephemeral.computeSecret(input.uaPublic);

  // RFC 8291 §3.4: IKM from the ECDH secret, keyed by the auth secret.
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), input.uaPublic, asPublic]);
  const ikm = hkdf(input.authSecret, ecdhSecret, keyInfo, 32);
  // RFC 8188 §2.2/2.3: content-encryption key and nonce (single record, SEQ = 0).
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([input.plaintext, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

// ---------------------------------------------------------------- Sending

const TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;
const URGENCIES: readonly Urgency[] = ['very-low', 'low', 'normal', 'high'];

/**
 * Encrypts `payload` (JSON) for one subscription and POSTs it. Never throws:
 * 2xx → 'ok'; 404/410 → 'gone' (the caller deletes the subscription); anything else, a bad
 * subscription, a disallowed endpoint, a timeout or a network error → 'error'.
 */
export async function sendPush(sub: PushSubscription, payload: unknown, opts: SendOptions): Promise<PushResult> {
  const log = opts.log ?? (() => {});
  try {
    if (!isAllowedEndpoint(sub?.endpoint)) {
      log('push: endpoint not allowed');
      return 'error';
    }
    const uaPublic = decodeExact(sub.keys?.p256dh, 65);
    const authSecret = decodeExact(sub.keys?.auth, 16);
    if (!isUncompressedPoint(uaPublic) || !authSecret) {
      log('push: bad subscription keys');
      return 'error';
    }
    const plaintext = Buffer.from(JSON.stringify(payload) ?? 'null');
    if (plaintext.length > MAX_PLAINTEXT - HEADER_LEN) {
      log('push: payload too large');
      return 'error';
    }
    const ttl = Math.max(0, Math.floor(opts.ttl));
    if (!Number.isFinite(ttl)) return 'error';
    const urgency = opts.urgency ?? 'normal';
    if (!URGENCIES.includes(urgency)) return 'error';

    const body = encryptPayload({ plaintext, uaPublic, authSecret });
    const headers: Record<string, string> = {
      Authorization: vapidAuthorization(sub.endpoint, opts.vapid, opts.now?.()),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: urgency,
    };
    if (opts.topic !== undefined) {
      if (!TOPIC_RE.test(opts.topic)) return 'error';
      headers['Topic'] = opts.topic;
    }

    const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, { ...init, body: new Uint8Array(init.body), redirect: 'error' }));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('timeout');
      }, opts.timeoutMs ?? 10_000);
    });
    try {
      const res = await Promise.race([
        doFetch(sub.endpoint, { method: 'POST', headers, body, signal: controller.signal }),
        timeout,
      ]);
      if (res === 'timeout') {
        log('push: timed out');
        return 'error';
      }
      if (res.status >= 200 && res.status < 300) return 'ok';
      if (res.status === 404 || res.status === 410) return 'gone';
      log(`push: service answered ${res.status}`);
      return 'error';
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    log(`push: failed (${err instanceof Error ? err.name : 'unknown'})`);
    return 'error';
  }
}
