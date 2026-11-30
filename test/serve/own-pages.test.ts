import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as reserved from '../../api/reserved.js';
import { handleSiteRequest } from '../../src/serve/site.js';
import { memoryStore } from '../../src/storage/memory.js';
import { createSiteStore, type ObjectSource } from '../../src/storage/store.js';
import { APP_SECURITY, pick, site, SITE_SECURITY } from './fixtures.js';
import { HOSTILE_PATHS } from './hostile-paths.js';
import { expectAppPageCsp, expectOwnPage, expectUntouched, HTML_TYPE, USER_FILES } from './own-page.js';

const objects = {
  ...site('u', USER_FILES),
  ...site('p', { 'index.html': { body: '<p>private</p>', contentType: HTML_TYPE } }, 'private'),
};
const failing: ObjectSource = {
  async get() {
    throw new Error('down');
  },
};
const request = (path: string, init?: RequestInit, source: ObjectSource = memoryStore(objects)) =>
  handleSiteRequest(new Request(`https://p.example${path}`, init), path, createSiteStore(source));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('boidem pages on site routes', () => {
  const cases: [string, number, () => Promise<Response>][] = [
    ['an unknown slug', 404, () => request('/missing/')],
    ['a private slug', 404, () => request('/p/')],
    ['a missing file', 404, () => request('/u/nope.html')],
    ['the root', 404, () => request('/')],
    ...HOSTILE_PATHS.map((path): [string, number, () => Promise<Response>] => [path, 404, () => request(path)]),
    ['POST', 405, () => request('/u/', { method: 'POST' })],
    ['a failing store', 500, () => request('/u/', undefined, failing)],
  ];

  it.each(cases)('%s gets a %i page with the credit and the sandbox headers', async (_, status, send) => {
    const res = await send();
    expect(res.status).toBe(status);
    expect(pick(res.headers, ['content-type', ...Object.keys(SITE_SECURITY), 'cache-control'])).toStrictEqual({
      'content-type': HTML_TYPE,
      ...SITE_SECURITY,
      'cache-control': 'no-store',
    });
    expectOwnPage(await res.text());
  });

  it('keeps the allow header on 405', async () => {
    expect((await request('/u/', { method: 'DELETE' })).headers.get('allow')).toBe('GET, HEAD');
  });
});

describe('boidem pages on /_b', () => {
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

  it.each(methods)(
    '%s gets an HTML 404 with the credit, the app headers, and a CSP that allows only its stylesheet',
    async (method) => {
      const res = reserved[method](new Request('https://p.example/_b/x', { method }));
      const html = await res.text();
      expect(res.status).toBe(404);
      const { 'content-security-policy': _, ...rest } = APP_SECURITY;
      expect(pick(res.headers, ['content-type', ...Object.keys(rest)])).toStrictEqual({
        'content-type': HTML_TYPE,
        ...rest,
      });
      expectOwnPage(html);
      expectAppPageCsp(res.headers.get('content-security-policy'), html);
    },
  );

  it('sends no body for HEAD', async () => {
    const res = reserved.HEAD(new Request('https://p.example/_b/x', { method: 'HEAD' }));
    expect(res.status).toBe(404);
    expect(res.body).toBeNull();
  });
});

describe('user files', () => {
  it.each(Object.keys(USER_FILES))('%s is served byte for byte', async (path) => {
    const res = await request(`/u/${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(USER_FILES[path]?.contentType);
    expectUntouched(path, Buffer.from(await res.arrayBuffer()), res.headers.get('content-length'));
  });
});
