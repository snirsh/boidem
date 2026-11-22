import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { APP_SECURITY, pick } from './fixtures.js';
import { HOSTILE_PATHS } from './hostile-paths.js';
import { listen, SANDBOX_NO_STORE, security } from './http.js';

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
type WebHandlers = Record<(typeof METHODS)[number], (request: Request) => Response | Promise<Response>>;

let send: Awaited<ReturnType<typeof listen>>['send'];
let close: () => Promise<unknown>;
let reserved: WebHandlers;
beforeAll(async () => {
  for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) vi.stubEnv(name, '');
  ({ send, close } = await listen((await import('../../api/serve.js')).default));
  reserved = await import('../../api/reserved.js');
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await close();
});

describe('api/serve', () => {
  it.each(['/s/', '/api/serve'])('answers %s with a 404 carrying the sandbox headers when R2 is not configured', async (path) => {
    const res = await send(path);
    expect(res.status).toBe(404);
    expect(security(res.headers)).toStrictEqual(SANDBOX_NO_STORE);
    expect(res.body).toBe('Not found\n');
  });

  it.each(METHODS)('answers %s with the sandbox headers', async (method) => {
    const res = await send('/s/', method);
    expect(res.status).toBe(method === 'GET' || method === 'HEAD' ? 404 : 405);
    expect(security(res.headers)).toStrictEqual(SANDBOX_NO_STORE);
    if (method !== 'GET' && method !== 'HEAD') expect(res.headers.allow).toBe('GET, HEAD');
  });

  it('sends no body for HEAD', async () => {
    expect((await send('/s/', 'HEAD')).body).toBe('');
  });

  it.each(['/s', '/s?q=1'])('still redirects %s to its slash form', async (path) => {
    const res = await send(path);
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe('/s/');
  });

  it.each(HOSTILE_PATHS)('answers the raw request-target %s with a sandboxed 404, not a redirect', async (path) => {
    const res = await send(path);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(security(res.headers)).toStrictEqual(SANDBOX_NO_STORE);
  });
});

describe('api/reserved', () => {
  it.each(METHODS)('answers %s /_b/anything with a 404 carrying the app headers', async (method) => {
    const res = await reserved[method](new Request('https://p.example/_b/anything', { method }));
    expect(res.status).toBe(404);
    expect(pick(res.headers, Object.keys(APP_SECURITY))).toStrictEqual(APP_SECURITY);
  });
});
