import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Shared by the server and the CLI. A sealed value is base64url(JSON) + "." + base64url(HMAC-SHA256(key, first part)).

export const ACTIONS = { deploy: 'deploy' } as const;
export type Action = (typeof ACTIONS)[keyof typeof ACTIONS];
export type TokenPayload = {
  v: 1;
  deviceId: string;
  slug: string;
  action: Action;
  iat: number;
  exp: number;
  nonce: string;
};

export const MAX_TOKEN_SECONDS = 600;
export const CLOCK_SKEW_SECONDS = 60;
export const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MIN_MASTER_KEY_BYTES = 32;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const mac = (key: Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();

// UPLOAD_HMAC_KEY is base64 (or base64url), as `openssl rand -base64 32` prints it.
export function parseMasterKey(value: string | undefined): Buffer | null {
  if (!value || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const key = Buffer.from(value, 'base64');
  return key.length >= MIN_MASTER_KEY_BYTES ? key : null;
}

export function deriveDeviceKey(masterKey: Buffer, deviceId: string): Buffer {
  if (!DEVICE_ID.test(deviceId)) throw new RangeError('invalid device id');
  return mac(masterKey, `boidem-device-v1:${deviceId}`);
}

export function seal(key: Buffer, payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}

// The key may depend on the payload (a device token names its device), so the payload is parsed before the MAC check.
// Returns undefined for anything malformed or wrongly signed.
export function unseal(sealed: string, keyFor: (payload: unknown) => Buffer | null): unknown {
  const parts = sealed.split('.');
  if (parts.length !== 2) return undefined;
  const [body = '', sig = ''] = parts;
  const payloadBytes = decodeBase64url(body);
  const claimed = decodeBase64url(sig);
  if (!payloadBytes || !claimed) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    return undefined;
  }
  const key = keyFor(payload);
  if (!key) return undefined;
  const expected = mac(key, body);
  return claimed.length === expected.length && timingSafeEqual(claimed, expected) ? payload : undefined;
}

// Rejects non-canonical encodings so one payload has exactly one valid token string.
function decodeBase64url(value: string): Buffer | undefined {
  if (!BASE64URL.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.toString('base64url') === value ? bytes : undefined;
}

export function mintToken(
  deviceKey: Buffer,
  claims: { deviceId: string; slug: string; action: Action },
  { now = Date.now(), ttlSeconds = 300 }: { now?: number; ttlSeconds?: number } = {},
): string {
  const iat = Math.floor(now / 1000);
  const payload: TokenPayload = {
    v: 1,
    ...claims,
    iat,
    exp: iat + ttlSeconds,
    nonce: randomBytes(16).toString('base64url'),
  };
  return seal(deviceKey, payload);
}

// Checks signature, lifetime, and scope. Returns the device id; the caller still checks the device registry.
export function verifyToken(
  token: string,
  masterKey: Buffer,
  expected: { slug: string; action: Action },
  now: number,
): string | null {
  const payload = unseal(token, (p) =>
    isObject(p) && typeof p.deviceId === 'string' && DEVICE_ID.test(p.deviceId)
      ? deriveDeviceKey(masterKey, p.deviceId)
      : null,
  );
  if (!isTokenPayload(payload)) return null;
  const nowSeconds = Math.floor(now / 1000);
  const { iat, exp } = payload;
  if (exp <= nowSeconds || exp <= iat || exp - iat > MAX_TOKEN_SECONDS || iat > nowSeconds + CLOCK_SKEW_SECONDS)
    return null;
  if (payload.slug !== expected.slug || payload.action !== expected.action) return null;
  return payload.deviceId;
}

function isTokenPayload(p: unknown): p is TokenPayload {
  return (
    isObject(p) &&
    p.v === 1 &&
    typeof p.deviceId === 'string' &&
    typeof p.slug === 'string' &&
    Object.values<unknown>(ACTIONS).includes(p.action) &&
    isInt(p.iat) &&
    isInt(p.exp) &&
    typeof p.nonce === 'string' &&
    NONCE.test(p.nonce)
  );
}
