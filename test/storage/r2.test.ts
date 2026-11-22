import { afterEach, describe, expect, it, vi } from 'vitest';
import { r2Source, storeFromEnv } from '../../src/storage/r2.js';

const config = { accountId: 'acct0123', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'not-a-real-secret', bucket: 'boidem' };

function fakeFetch(respond: () => Response) {
  const calls: { url: string; headers: Headers }[] = [];
  const responses: Response[] = [];
  const impl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    const res = respond();
    responses.push(res);
    return res;
  };
  return { calls, responses, impl };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('r2Source', () => {
  it('sends a path-style GET signed for region auto and service s3', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T10:15:00Z'));
    const fetch = fakeFetch(() => new Response('{}', { headers: { 'content-length': '2' } }));
    await r2Source(config, fetch.impl).get('slugs/a b!.json');
    const [call] = fetch.calls;
    expect(call?.url).toBe('https://acct0123.r2.cloudflarestorage.com/boidem/slugs/a%20b%21.json');
    expect(call?.headers.get('x-amz-content-sha256')).toBe('UNSIGNED-PAYLOAD');
    expect(call?.headers.get('x-amz-date')).toBe('20261122T101500Z');
    expect(call?.headers.get('authorization')).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261122\/auto\/s3\/aws4_request,SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature=[0-9a-f]{64}$/,
    );
  });

  it('passes the response body through unbuffered, sized by Content-Length', async () => {
    const fetch = fakeFetch(() => new Response('hello', { headers: { 'content-length': '5' } }));
    const object = await r2Source(config, fetch.impl).get('blobs/abc');
    expect(object?.size).toBe(5);
    expect(object?.body).toBe(fetch.responses[0]?.body);
    expect(await new Response(object?.body).text()).toBe('hello');
  });

  it('returns null for a 404', async () => {
    const fetch = fakeFetch(() => new Response('<Error>NoSuchKey</Error>', { status: 404 }));
    expect(await r2Source(config, fetch.impl).get('slugs/missing.json')).toBeNull();
  });

  it('throws on a 500 without the response body and cancels it', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<Error>internal detail</Error>'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetch = fakeFetch(() => new Response(body, { status: 500 }));
    const error: unknown = await r2Source(config, fetch.impl).get('slugs/s.json').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('500');
    expect((error as Error).message).not.toContain('internal detail');
    expect(cancelled).toBe(true);
  });
});

describe('storeFromEnv', () => {
  const env = { R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'b', R2_SECRET_ACCESS_KEY: 'c', R2_BUCKET: 'd' };

  it('builds a store when every variable is set', () => {
    expect(storeFromEnv(env)).not.toBeNull();
  });

  it.each(Object.keys(env))('returns null when %s is missing or empty', (name) => {
    expect(storeFromEnv({ ...env, [name]: undefined })).toBeNull();
    expect(storeFromEnv({ ...env, [name]: '' })).toBeNull();
  });
});
