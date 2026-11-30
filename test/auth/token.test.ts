import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveDeviceKey, mintToken, parseMasterKey, verifyToken } from '../../src/auth/token.js';

const master = randomBytes(32);
const NOW = Date.UTC(2026, 10, 22, 12);

describe('parseMasterKey', () => {
  it('accepts 32 bytes of base64 or base64url and refuses anything shorter or malformed', () => {
    expect(parseMasterKey(master.toString('base64'))?.equals(master)).toBe(true);
    expect(parseMasterKey(master.toString('base64url'))?.equals(master)).toBe(true);
    expect(parseMasterKey(randomBytes(31).toString('base64'))).toBeNull();
    expect(parseMasterKey(`${master.toString('base64')}!`)).toBeNull();
    expect(parseMasterKey('')).toBeNull();
    expect(parseMasterKey(undefined)).toBeNull();
  });
});

describe('device tokens', () => {
  it('verifies a token minted with the derived device key and returns its device', () => {
    const token = mintToken(
      deriveDeviceKey(master, 'laptop'),
      { deviceId: 'laptop', slug: 's', action: 'deploy' },
      { now: NOW },
    );
    expect(verifyToken(token, master, { slug: 's', action: 'deploy' }, NOW)).toBe('laptop');
  });

  it('refuses a token that lives longer than 10 minutes', () => {
    const key = deriveDeviceKey(master, 'laptop');
    const token = mintToken(key, { deviceId: 'laptop', slug: 's', action: 'deploy' }, { now: NOW, ttlSeconds: 601 });
    expect(verifyToken(token, master, { slug: 's', action: 'deploy' }, NOW)).toBeNull();
  });

  it('refuses a token issued more than 60 s in the future', () => {
    const key = deriveDeviceKey(master, 'laptop');
    const token = mintToken(key, { deviceId: 'laptop', slug: 's', action: 'deploy' }, { now: NOW + 61_000 });
    expect(verifyToken(token, master, { slug: 's', action: 'deploy' }, NOW)).toBeNull();
    const skewed = mintToken(key, { deviceId: 'laptop', slug: 's', action: 'deploy' }, { now: NOW + 59_000 });
    expect(verifyToken(skewed, master, { slug: 's', action: 'deploy' }, NOW)).toBe('laptop');
  });

  it('refuses device ids outside the allowed pattern', () => {
    expect(() => deriveDeviceKey(master, 'Laptop')).toThrow(RangeError);
  });
});
