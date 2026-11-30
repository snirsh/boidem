import { afterEach, describe, expect, it, vi } from 'vitest';
import { r2Store, StoreError, storeFromEnv } from '../../src/storage/r2.js';

const config = {
  accountId: 'acct0123',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'not-a-real-secret',
  bucket: 'boidem',
};

function fakeFetch(respond: () => Response) {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const responses: Response[] = [];
  const impl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body,
    });
    const res = respond();
    responses.push(res);
    return res;
  };
  return { calls, responses, impl };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('r2Store', () => {
  it('sends a path-style GET signed for region auto and service s3', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T10:15:00Z'));
    const fetch = fakeFetch(() => new Response('{}', { headers: { 'content-length': '2' } }));
    await r2Store(config, fetch.impl).get('slugs/a b!.json');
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
    const object = await r2Store(config, fetch.impl).get('blobs/abc');
    expect(object?.size).toBe(5);
    expect(object?.body).toBe(fetch.responses[0]?.body);
    expect(await new Response(object?.body).text()).toBe('hello');
  });

  it('returns null for a 404', async () => {
    const fetch = fakeFetch(() => new Response('<Error>NoSuchKey</Error>', { status: 404 }));
    expect(await r2Store(config, fetch.impl).get('slugs/missing.json')).toBeNull();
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
    const error: unknown = await r2Store(config, fetch.impl)
      .get('slugs/s.json')
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('500');
    expect((error as Error).message).not.toContain('internal detail');
    expect(cancelled).toBe(true);
  });
});

describe('r2Store content encoding', () => {
  // Mimics Cloudflare in front of R2: compressible types are gzipped and chunked unless the client asks for identity.
  const r2Edge: typeof fetch = async (_input, init) => {
    const body = '{"laptop":{"revoked":false}}';
    const headers = new Headers({ 'content-type': 'application/json', etag: '"e1"' });
    if (new Headers(init?.headers).get('accept-encoding') === 'identity')
      headers.set('content-length', String(body.length));
    return new Response(init?.method === 'HEAD' ? null : body, { headers });
  };

  it('reads a compressible object through an edge that would otherwise strip Content-Length', async () => {
    const store = r2Store(config, r2Edge);
    const object = await store.get('devices.json');
    expect(object?.size).toBe(28);
    expect(await new Response(object?.body).text()).toBe('{"laptop":{"revoked":false}}');
    expect(await store.head('devices.json')).toStrictEqual({ size: 28, etag: '"e1"' });
  });

  it('asks for identity on every request without signing it', async () => {
    const fetch = fakeFetch(() => new Response('{}', { headers: { 'content-length': '2' } }));
    const store = r2Store(config, fetch.impl);
    await store.get('a');
    await store.head('a');
    await store.putJson('a', '{}');
    expect(fetch.calls.map((c) => c.method)).toStrictEqual(['GET', 'HEAD', 'PUT']);
    for (const call of fetch.calls) {
      expect(call.headers.get('accept-encoding')).toBe('identity');
      expect(call.headers.get('authorization')).not.toContain('accept-encoding');
    }
  });
});

describe('r2Store writes', () => {
  const at =
    (status: number, headers: Record<string, string> = {}, body: string | null = null) =>
    () =>
      new Response(body, { status, headers });

  it('heads an object for its size and etag, and returns null for a 404', async () => {
    const present = fakeFetch(at(200, { 'content-length': '42', etag: '"abc"' }));
    expect(await r2Store(config, present.impl).head('blobs/x')).toStrictEqual({ size: 42, etag: '"abc"' });
    expect(present.calls[0]?.method).toBe('HEAD');
    expect(await r2Store(config, fakeFetch(at(404)).impl).head('blobs/x')).toBeNull();
  });

  it('signs the JSON body and the conditional headers of a PUT', async () => {
    const fetch = fakeFetch(at(200, { etag: '"v2"' }));
    const store = r2Store(config, fetch.impl);
    expect(await store.putJson('slugs/s.json', '{"a":1}', { ifMatch: '"v1"' })).toStrictEqual({ etag: '"v2"' });
    expect(await store.putJson('slugs/t.json', '{}', { ifNoneMatch: '*' })).toStrictEqual({ etag: '"v2"' });
    const [swap, create] = fetch.calls;
    expect(swap?.method).toBe('PUT');
    expect(swap?.body).toBe('{"a":1}');
    expect(swap?.headers.get('if-match')).toBe('"v1"');
    expect(swap?.headers.get('x-amz-content-sha256')).toBe(
      '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
    );
    expect(swap?.headers.get('authorization')).toContain(
      'SignedHeaders=content-type;host;if-match;x-amz-content-sha256;x-amz-date,',
    );
    expect(create?.headers.get('if-none-match')).toBe('*');
  });

  it('reports a 412 as a typed precondition failure', async () => {
    const store = r2Store(config, fakeFetch(at(412)).impl);
    expect(await store.putJson('slugs/s.json', '{}', { ifNoneMatch: '*' })).toBe('precondition-failed');
  });

  it('copies with an encoded x-amz-copy-source and fails on an error inside a 200 body', async () => {
    const ok = fakeFetch(at(200, {}, '<CopyObjectResult/>'));
    await r2Store(config, ok.impl).copy('staging/d/a b', 'blobs/a b');
    expect(ok.calls[0]?.url).toBe('https://acct0123.r2.cloudflarestorage.com/boidem/blobs/a%20b');
    expect(ok.calls[0]?.headers.get('x-amz-copy-source')).toBe('/boidem/staging/d/a%20b');
    const broken = r2Store(config, fakeFetch(at(200, {}, '<Error><Code>InternalError</Code></Error>')).impl);
    await expect(broken.copy('a', 'b')).rejects.toBeInstanceOf(StoreError);
  });

  it('treats deleting a missing key as success and other failures as StoreError', async () => {
    await r2Store(config, fakeFetch(at(404)).impl).delete('x');
    await expect(r2Store(config, fakeFetch(at(500)).impl).delete('x')).rejects.toBeInstanceOf(StoreError);
  });

  it('lists every key under a prefix across pages with a signed ListObjectsV2', async () => {
    const pages = [
      '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>slugs/a.json</Key></Contents><Contents><Key>slugs/b&amp;c.json</Key></Contents><NextContinuationToken>t/1+=</NextContinuationToken></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>slugs/d.json</Key></Contents></ListBucketResult>',
    ];
    const fetch = fakeFetch(() => new Response(pages.shift() ?? ''));
    expect(await r2Store(config, fetch.impl).list('slugs/')).toStrictEqual([
      'slugs/a.json',
      'slugs/b&c.json',
      'slugs/d.json',
    ]);
    const [first, second] = fetch.calls.map((c) => new URL(c.url));
    expect(first?.pathname).toBe('/boidem');
    expect(Object.fromEntries(first?.searchParams ?? [])).toStrictEqual({ 'list-type': '2', prefix: 'slugs/' });
    expect(second?.searchParams.get('continuation-token')).toBe('t/1+=');
    expect(fetch.calls[0]?.method).toBe('GET');
    expect(fetch.calls[0]?.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
  });

  it('fails a list on an error status or an error inside a 200 body', async () => {
    await expect(r2Store(config, fakeFetch(at(403, {}, '<Error/>')).impl).list('slugs/')).rejects.toThrow(StoreError);
    await expect(
      r2Store(config, fakeFetch(at(200, {}, '<Error><Code>x</Code></Error>')).impl).list('slugs/'),
    ).rejects.toThrow(StoreError);
  });

  it('presigns a path-style PUT on a custom endpoint, binding length and type', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T10:15:00Z'));
    const store = r2Store(
      { ...config, endpoint: 'http://127.0.0.1:9000/', region: 'us-east-1' },
      fakeFetch(at(500)).impl,
    );
    const url = new URL(store.presignPut('staging/d/h', { contentLength: 5, contentType: 'text/css; charset=utf-8' }));
    expect(url.origin + url.pathname).toBe('http://127.0.0.1:9000/boidem/staging/d/h');
    expect(url.searchParams.get('X-Amz-Credential')).toBe('AKIDEXAMPLE/20261122/us-east-1/s3/aws4_request');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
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
