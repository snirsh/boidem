import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { APP_SECURITY } from './serve/fixtures.js';

let port: number;
let close: () => Promise<unknown>;
const fetches: string[] = [];
beforeAll(async () => {
  vi.stubEnv('UPLOAD_HMAC_KEY', '');
  for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'])
    vi.stubEnv(name, 'fake');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    fetches.push(String(input));
    return new Response(null, { status: 500 });
  });
  const server = createServer((await import('../api/deploy.js')).default);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  close = () => new Promise((resolve) => server.close(resolve));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await close();
});

function send(path: string, method: string, body?: string) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const headers = { host: 'evil.example', 'content-type': 'application/json' };
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('api/deploy without UPLOAD_HMAC_KEY', () => {
  it.each([
    ['/_b/api/deploy', 'POST'],
    ['/_b/api/deploy/finalize', 'POST'],
    ['/_b/api/deploy', 'GET'],
    ['/_b/api/anything?x=1', 'POST'],
  ])('answers %s %s with 503 not configured, the app headers, and no storage call', async (path, method) => {
    const res = await send(path, method, method === 'POST' ? '{"slug":"s"}' : undefined);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toStrictEqual({ error: 'not configured' });
    expect(Object.fromEntries(Object.keys(APP_SECURITY).map((k) => [k, res.headers[k]]))).toStrictEqual(APP_SECURITY);
    expect(fetches).toStrictEqual([]);
  });
});
