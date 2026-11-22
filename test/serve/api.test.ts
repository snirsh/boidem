import { beforeAll, describe, expect, it, vi } from 'vitest';
import { APP_SECURITY, pick, SITE_SECURITY } from './fixtures.js';

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
type Handlers = Record<(typeof METHODS)[number], (request: Request) => Response | Promise<Response>>;

let serve: Handlers;
let reserved: Handlers;
beforeAll(async () => {
  for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) vi.stubEnv(name, '');
  serve = await import('../../api/serve.js');
  reserved = await import('../../api/reserved.js');
  return () => vi.unstubAllEnvs();
});

const request = (path: string, method = 'GET') => new Request(`https://p.example${path}`, { method });

describe('api/serve', () => {
  it.each(['/s/', '/api/serve'])('answers %s with a 404 carrying the sandbox headers when R2 is not configured', async (path) => {
    const res = await serve.GET(request(path));
    expect(res.status).toBe(404);
    expect(pick(res.headers, Object.keys(SITE_SECURITY))).toStrictEqual(SITE_SECURITY);
  });

  it.each(METHODS)('exports %s with the sandbox headers', async (method) => {
    const res = await serve[method](request('/s/', method));
    expect(res.status).toBe(method === 'GET' || method === 'HEAD' ? 404 : 405);
    expect(pick(res.headers, Object.keys(SITE_SECURITY))).toStrictEqual(SITE_SECURITY);
  });
});

describe('api/reserved', () => {
  it.each(METHODS)('answers %s /_b/anything with a 404 carrying the app headers', async (method) => {
    const res = await reserved[method](request('/_b/anything', method));
    expect(res.status).toBe(404);
    expect(pick(res.headers, Object.keys(APP_SECURITY))).toStrictEqual(APP_SECURITY);
  });
});
