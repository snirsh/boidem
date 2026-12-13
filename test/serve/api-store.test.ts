import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { etagOf, sha256, site } from './fixtures.js';
import { HOSTILE_PATHS } from './hostile-paths.js';
import { listen, SANDBOX_NO_STORE, security } from './http.js';
import { expectOwnPage, expectUntouched, USER_FILES } from './own-page.js';

const CSS = 'body { color: rebeccapurple }\n';
const CSS_TYPE = 'text/css; charset=utf-8';
const HTML = 'text/html; charset=utf-8';
const objects = {
  ...site('s', {
    'style.css': { body: CSS, contentType: CSS_TYPE },
    '%2e%2e/x': { body: '<!doctype html><title>decoy</title>\n', contentType: HTML },
  }),
  ...site('x', { 'index.html': { body: '<!doctype html><title>x</title>\n', contentType: HTML } }),
  ...site('u', USER_FILES),
};
const BUCKET_PREFIX = '/boidem/';

const fetched: string[] = [];
let send: Awaited<ReturnType<typeof listen>>['send'];
let close: () => Promise<unknown>;
beforeAll(async () => {
  vi.stubEnv('R2_ACCOUNT_ID', 'acct0123');
  vi.stubEnv('R2_ACCESS_KEY_ID', 'AKIDEXAMPLE');
  vi.stubEnv('R2_SECRET_ACCESS_KEY', 'not-a-real-secret');
  vi.stubEnv('R2_BUCKET', 'boidem');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const key = decodeURIComponent(new URL(input).pathname.slice(BUCKET_PREFIX.length));
    fetched.push(key);
    const body = objects[key as keyof typeof objects];
    if (body === undefined) return new Response(null, { status: 404 });
    return new Response(body, { headers: { 'content-length': String(Buffer.byteLength(body)) } });
  });
  ({ send, close } = await listen((await import('../../api/serve.js')).default));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await close();
});

const blobs = () => fetched.filter((key) => key.startsWith('blobs/'));

describe('api/serve backed by R2', () => {
  it('streams a file with its status, headers, and bytes', async () => {
    fetched.length = 0;
    const res = await send('/s/style.css');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe(CSS_TYPE);
    expect(res.headers.etag).toBe(etagOf(CSS, CSS_TYPE));
    expect(res.headers['content-length']).toBe(String(Buffer.byteLength(CSS)));
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.body).toBe(CSS);
    expect(blobs()).toStrictEqual([`blobs/${sha256(CSS)}`]);
  });

  it('answers HEAD with the GET headers and no body', async () => {
    const res = await send('/s/style.css', 'HEAD');
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe(String(Buffer.byteLength(CSS)));
    expect(res.body).toBe('');
  });

  it.each(HOSTILE_PATHS)('answers the raw request-target %s with a sandboxed 404 and reads no blob', async (path) => {
    fetched.length = 0;
    const res = await send(path);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(security(res.headers)).toStrictEqual(SANDBOX_NO_STORE);
    expectOwnPage(res.body);
    expect(blobs()).toStrictEqual([]);
  });

  it.each(Object.keys(USER_FILES))('streams the user file %s byte for byte', async (path) => {
    const res = await send(`/u/${path}`);
    expect(res.status).toBe(200);
    expectUntouched(path, res.bytes, res.headers['content-length']);
  });
});
