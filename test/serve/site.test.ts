import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { siteResponse } from '../../src/serve/respond.js';
import { handleSiteRequest, parseSitePath } from '../../src/serve/site.js';
import { memoryStore } from '../../src/storage/memory.js';
import { createSiteStore, type ObjectSource } from '../../src/storage/store.js';
import { etagOf, pick, recording, sha256, site, SITE_SECURITY } from './fixtures.js';
import { HOSTILE_PATHS } from './hostile-paths.js';
import { expectOwnPage } from './own-page.js';

const HTML = 'text/html; charset=utf-8';
const CSS_TYPE = 'text/css; charset=utf-8';
const PUBLIC_CACHE = 'public, max-age=0, must-revalidate, s-maxage=60';
const INDEX = '<!doctype html><title>s</title>\n';
const DIR_INDEX = '<!doctype html><title>s/dir</title>\n';
const CSS = 'body { color: rebeccapurple }\n';
const OTHER_SITE = '<!doctype html><title>not part of s</title>\n';
const DECOY = '<!doctype html><title>decoy</title>\n';
const DECOY_PATHS = ['../x', '..\\x', '\u0000', '/x', '%2e%2e/x'];
const LONGEST_SLUG = 'a'.repeat(63);
const ERROR_SECRET = 'r2-secret-token-0xDEADBEEF';

const objects = {
  ...site('s', {
    'index.html': { body: INDEX, contentType: HTML },
    'dir/index.html': { body: DIR_INDEX, contentType: HTML },
    'style.css': { body: CSS, contentType: CSS_TYPE },
    ...Object.fromEntries(DECOY_PATHS.map((path) => [path, { body: DECOY, contentType: HTML }])),
  }),
  ...site('x', { 'index.html': { body: OTHER_SITE, contentType: HTML } }),
  ...site('p', { 'index.html': { body: OTHER_SITE, contentType: HTML } }, 'private'),
  ...site(LONGEST_SLUG, { 'index.html': { body: INDEX, contentType: HTML } }),
};
const sDeployment = `deployments/${(JSON.parse(String(objects['slugs/s.json'])) as { current: string }).current}.json`;

function serve(source: ObjectSource = memoryStore(objects)) {
  const recorded = recording(source);
  const store = createSiteStore(recorded.source);
  const request = (path: string, init?: RequestInit) =>
    handleSiteRequest(new Request(`https://p.example${path}`, init), path, store);
  return { keys: recorded.keys, request };
}

const blobKeys = (keys: string[]) => keys.filter((key) => key.startsWith('blobs/'));
const without = (key: string) => Object.fromEntries(Object.entries(objects).filter(([k]) => k !== key));

function failingAt(prefix: string): ObjectSource {
  const inner = memoryStore(objects);
  return {
    async get(key) {
      if (key.startsWith(prefix)) throw new Error(ERROR_SECRET);
      return inner.get(key);
    },
  };
}

let errors: MockInstance<typeof console.error>;
beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('serving files', () => {
  it('serves a file with its manifest headers and bytes', async () => {
    const res = await serve().request('/s/style.css');
    expect(res.status).toBe(200);
    expect(pick(res.headers, ['content-type', 'etag', 'cache-control', 'content-length'])).toStrictEqual({
      'content-type': CSS_TYPE,
      etag: etagOf(CSS, CSS_TYPE),
      'cache-control': PUBLIC_CACHE,
      'content-length': String(Buffer.byteLength(CSS)),
    });
    expect(await res.text()).toBe(CSS);
  });

  it('maps a trailing slash to index.html', async () => {
    const { request } = serve();
    expect(await (await request('/s/')).text()).toBe(INDEX);
    expect(await (await request('/s/dir/')).text()).toBe(DIR_INDEX);
  });

  it('does not treat a directory without a trailing slash as its index', async () => {
    const res = await serve().request('/s/dir');
    expect(res.status).toBe(404);
    expectOwnPage(await res.text());
  });

  it('ignores the query string', async () => {
    expect(await (await serve().request('/s/style.css?v=2')).text()).toBe(CSS);
  });

  it('answers the root with 404', async () => {
    const res = await serve().request('/');
    expect(res.status).toBe(404);
    expectOwnPage(await res.text());
  });

  it.each(['/s', '/missing'])('redirects %s to its slash form before reading storage', async (path) => {
    const { request, keys } = serve();
    const res = await request(path);
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`${path}/`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('');
    expect(keys).toStrictEqual([]);
  });
});

describe('security headers', () => {
  const cases: [number, () => Promise<Response>][] = [
    [200, () => serve().request('/s/')],
    [304, () => serve().request('/s/', { headers: { 'if-none-match': etagOf(INDEX, HTML) } })],
    [404, () => serve().request('/missing/')],
    [405, () => serve().request('/s/', { method: 'POST' })],
    [308, () => serve().request('/s')],
    [500, () => serve(failingAt('slugs/')).request('/s/')],
  ];

  it.each(cases)('a %i response carries the sandbox headers', async (status, send) => {
    const res = await send();
    expect(res.status).toBe(status);
    expect(pick(res.headers, Object.keys(SITE_SECURITY))).toStrictEqual(SITE_SECURITY);
  });

  it('keeps the sandbox headers and cache policy when a caller passes its own', () => {
    const res = siteResponse(200, 'none', {
      'content-security-policy': 'default-src *',
      'x-content-type-options': 'sniff',
      'referrer-policy': 'unsafe-url',
      'cache-control': 'public, max-age=31536000',
    });
    expect(pick(res.headers, [...Object.keys(SITE_SECURITY), 'cache-control'])).toStrictEqual({
      ...SITE_SECURITY,
      'cache-control': 'no-store',
    });
  });

  it('sandboxes without same-origin, and lets downloads and popups out', async () => {
    const tokens = ((await serve().request('/s/')).headers.get('content-security-policy') ?? '').split(/\s+/);
    expect(tokens).toContain('sandbox');
    expect(tokens).not.toContain('allow-same-origin');
    expect(tokens).toContain('allow-downloads');
    expect(tokens).toContain('allow-popups-to-escape-sandbox');
  });
});

describe('private slugs', () => {
  it('answers a private slug exactly like a missing one, without reading its manifest', async () => {
    const hidden = serve();
    const missing = serve();
    const a = await hidden.request('/p/');
    const b = await missing.request('/missing/');
    expect(a.status).toBe(404);
    expect(a.status).toBe(b.status);
    expect([...a.headers]).toStrictEqual([...b.headers]);
    expect(new Uint8Array(await a.arrayBuffer())).toStrictEqual(new Uint8Array(await b.arrayBuffer()));
    expect(hidden.keys).toStrictEqual(['slugs/p.json']);
  });
});

describe('path traversal', () => {
  it.each(HOSTILE_PATHS)('the raw target %s gives a sandboxed 404 and requests no blob', async (path) => {
    const { request, keys } = serve();
    const res = await request(path);
    expect(res.status).toBe(404);
    expect(res.headers.get('location')).toBeNull();
    expect(pick(res.headers, [...Object.keys(SITE_SECURITY), 'cache-control'])).toStrictEqual({
      ...SITE_SECURITY,
      'cache-control': 'no-store',
    });
    expect(blobKeys(keys)).toStrictEqual([]);
  });

  it.each(['/s/a\u0001b', '/s/a\u0000b', '/s/a\u007fb'])(
    'the raw target %j with a control character is not found',
    async (path) => {
      const { request, keys } = serve();
      expect((await request(path)).status).toBe(404);
      expect(blobKeys(keys)).toStrictEqual([]);
    },
  );

  it('applies the rule to the path only, not the query', async () => {
    expect(await (await serve().request('/s/style.css?next=../x%2f')).text()).toBe(CSS);
  });

  it('requests the blob of a legitimate file', async () => {
    const { request, keys } = serve();
    expect((await request('/s/style.css')).status).toBe(200);
    expect(blobKeys(keys)).toStrictEqual([`blobs/${sha256(CSS)}`]);
  });

  it.each(['/s/constructor', '/s/__proto__', '/s/toString'])('%s is not found', async (path) => {
    const { request, keys } = serve();
    expect((await request(path)).status).toBe(404);
    expect(blobKeys(keys)).toStrictEqual([]);
  });
});

describe('parseSitePath on raw input', () => {
  it.each(['/s/../x', '/s/./x', '/s/a\\b', '/s/%2e%2e/x', '/s/a\u0001b', '/s/a%2Fb', '/s/%zz'])(
    '%j is not found',
    (raw) => {
      expect(parseSitePath(raw)).toStrictEqual({ kind: 'not-found' });
    },
  );

  it('decodes each segment once', () => {
    expect(parseSitePath('/s/a%20b/%2541.txt')).toStrictEqual({ kind: 'lookup', slug: 's', path: 'a b/%41.txt' });
  });

  it.each(['/s/%252e.txt', '/s/a%252Fb', '/s/a%255cb', '/s/a%2500b'])(
    '%j double-encodes a dot, slash, backslash, or NUL and is not found',
    (raw) => {
      expect(parseSitePath(raw)).toStrictEqual({ kind: 'not-found' });
    },
  );
});

describe('slugs', () => {
  const reserved = ['_b', 'api', 'admin', 'login', 'static', 'favicon.ico', 'robots.txt', '.well-known'];
  const invalid = ['API', '-a', 'a'.repeat(64), 'a_b'];

  it.each([...reserved, ...invalid])('/%s/ is not found and reads nothing', async (slug) => {
    const { request, keys } = serve();
    const res = await request(`/${slug}/`);
    expect(res.status).toBe(404);
    expectOwnPage(await res.text());
    expect(keys).toStrictEqual([]);
  });

  it('serves a 63-character slug', async () => {
    expect(await (await serve().request(`/${LONGEST_SLUG}/`)).text()).toBe(INDEX);
  });
});

describe('conditional requests and HEAD', () => {
  const tag = etagOf(INDEX, HTML);

  it.each([tag, `W/${tag}`, `"stale", ${tag}`, '*'])(
    'If-None-Match %s gives 304 without reading the blob',
    async (value) => {
      const { request, keys } = serve();
      const res = await request('/s/', { headers: { 'if-none-match': value } });
      expect(res.status).toBe(304);
      expect(res.body).toBeNull();
      expect(pick(res.headers, ['etag', 'cache-control'])).toStrictEqual({ etag: tag, 'cache-control': PUBLIC_CACHE });
      expect(blobKeys(keys)).toStrictEqual([]);
    },
  );

  it('serves an .mp3 stored as application/octet-stream as an audio/mpeg download, and revalidates on that type', async () => {
    const song = 'ID3 same bytes';
    const { request } = serve(
      memoryStore(site('m', { 'a/Song.MP3': { body: song, contentType: 'application/octet-stream' } })),
    );
    const served = ['content-type', 'content-disposition', 'etag'];
    const audio = {
      'content-type': 'audio/mpeg',
      'content-disposition': 'attachment',
      etag: etagOf(song, 'audio/mpeg'),
    };
    const get = await request('/m/a/Song.MP3');
    expect(pick(get.headers, served)).toStrictEqual(audio);
    expect(await get.text()).toBe(song);
    expect(pick((await request('/m/a/Song.MP3', { method: 'HEAD' })).headers, served)).toStrictEqual(audio);
    for (const stale of [`"${sha256(song)}"`, etagOf(song, 'application/octet-stream')]) {
      expect((await request('/m/a/Song.MP3', { headers: { 'if-none-match': stale } })).status).toBe(200);
    }
    const fresh = await request('/m/a/Song.MP3', { headers: { 'if-none-match': audio.etag } });
    expect([fresh.status, fresh.headers.get('etag')]).toStrictEqual([304, audio.etag]);
    expect(pick(fresh.headers, Object.keys(SITE_SECURITY))).toStrictEqual(SITE_SECURITY);
  });

  it('serves the file again when a redeploy keeps its bytes but changes its content type', async () => {
    const body = 'same bytes';
    const before = serve(memoryStore(site('t', { 'a.txt': { body, contentType: 'application/octet-stream' } })));
    const cached = (await before.request('/t/a.txt')).headers.get('etag') ?? '';
    const after = serve(memoryStore(site('t', { 'a.txt': { body, contentType: 'text/plain; charset=utf-8' } })));
    const res = await after.request('/t/a.txt', { headers: { 'if-none-match': cached } });
    expect([res.status, res.headers.get('content-type')]).toStrictEqual([200, 'text/plain; charset=utf-8']);
  });

  it('serves the file when If-None-Match names another version', async () => {
    const res = await serve().request('/s/', { headers: { 'if-none-match': '"stale"' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
  });

  it('answers HEAD with the GET headers and no body, without reading the blob', async () => {
    const { request, keys } = serve();
    const head = await request('/s/style.css', { method: 'HEAD' });
    const get = await serve().request('/s/style.css');
    expect(head.status).toBe(200);
    expect([...head.headers]).toStrictEqual([...get.headers]);
    expect(await head.text()).toBe('');
    expect(blobKeys(keys)).toStrictEqual([]);
  });
});

describe('methods', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('%s gives 405', async (method) => {
    const { request, keys } = serve();
    const res = await request('/s/', { method });
    expect(res.status).toBe(405);
    expect(pick(res.headers, ['allow', 'cache-control'])).toStrictEqual({
      allow: 'GET, HEAD',
      'cache-control': 'no-store',
    });
    expect(keys).toStrictEqual([]);
  });
});

describe('errors', () => {
  it.each(['slugs/', 'deployments/', 'blobs/'])('a source that throws at %s gives a generic 500', async (prefix) => {
    const res = await serve(failingAt(prefix)).request('/s/');
    const body = await res.text();
    expect(res.status).toBe(500);
    expectOwnPage(body);
    expect(body).not.toContain(ERROR_SECRET);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify([...res.headers])).not.toContain(ERROR_SECRET);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  const badRecord = JSON.stringify({ current: 'x', previous: [], visibility: 'public', createdAt: '', lastSeen: '' });
  const negativeSize = String(objects[sDeployment]).replace(/"size":\d+/, '"size":-1');
  const arrayFiles = JSON.stringify({ files: [], kind: 'site', renderer: null, createdAt: '', deviceId: '' });
  const broken: [string, typeof objects][] = [
    ['slug JSON that does not parse', { ...objects, 'slugs/s.json': '{"current":' }],
    ['a slug record with a non-hex deployment', { ...objects, 'slugs/s.json': badRecord }],
    ['a manifest with a negative size', { ...objects, [sDeployment]: negativeSize }],
    ['a manifest whose files is an array', { ...objects, [sDeployment]: arrayFiles }],
    ['a missing manifest', without(sDeployment)],
    ['a missing blob', without(`blobs/${sha256(INDEX)}`)],
  ];

  it.each(broken)('%s gives 500', async (_, fixture) => {
    const res = await serve(memoryStore(fixture)).request('/s/');
    expect(res.status).toBe(500);
    expectOwnPage(await res.text());
  });

  it('gives 500 and cancels the body when the blob size disagrees with the manifest', async () => {
    let cancelled = false;
    const inner = memoryStore(objects);
    const source: ObjectSource = {
      async get(key) {
        const object = await inner.get(key);
        if (!object || !key.startsWith('blobs/')) return object;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return { body, size: object.size + 1 };
      },
    };
    const res = await serve(source).request('/s/');
    expect(res.status).toBe(500);
    expect(cancelled).toBe(true);
  });
});

describe('without a store', () => {
  const request = (path: string, init?: RequestInit) =>
    handleSiteRequest(new Request(`https://p.example${path}`, init), path, null);

  it('answers every lookup with 404 and the sandbox headers', async () => {
    const res = await request('/s/');
    expect(res.status).toBe(404);
    expect(pick(res.headers, Object.keys(SITE_SECURITY))).toStrictEqual(SITE_SECURITY);
  });

  it('still redirects and still rejects other methods', async () => {
    expect((await request('/s')).status).toBe(308);
    expect((await request('/s/', { method: 'POST' })).status).toBe(405);
  });
});

describe('store caching', () => {
  it('caches slug lookups, misses included, for 30 s and manifests for good', async () => {
    let clock = 0;
    const { keys, source } = recording(memoryStore(objects));
    const store = createSiteStore(source, { now: () => clock });
    const get = (path: string) => handleSiteRequest(new Request(`https://p.example${path}`), path, store);
    const metadataKeys = () => keys.filter((key) => !key.startsWith('blobs/'));

    await get('/s/');
    await get('/missing/');
    clock = 29_999;
    await get('/s/style.css');
    await get('/missing/');
    expect(metadataKeys()).toStrictEqual(['slugs/s.json', sDeployment, 'slugs/missing.json']);

    clock = 30_000;
    await get('/s/');
    await get('/missing/');
    expect(metadataKeys()).toStrictEqual([
      'slugs/s.json',
      sDeployment,
      'slugs/missing.json',
      'slugs/s.json',
      'slugs/missing.json',
    ]);
  });

  it('bounds the slug cache so a scan of random slugs cannot grow it forever', async () => {
    const { keys, source } = recording(memoryStore(objects));
    const store = createSiteStore(source, { now: () => 0 });
    await store.getSlug('s');
    for (let i = 0; i < 1000; i++) await store.getSlug(`scan-${i}`);
    await store.getSlug('s');
    expect(keys.filter((key) => key === 'slugs/s.json')).toHaveLength(2);
  });

  it('retries a read that failed', async () => {
    let down = true;
    const inner = memoryStore(objects);
    const store = createSiteStore({
      async get(key) {
        if (down) throw new Error('unavailable');
        return inner.get(key);
      },
    });
    const get = () => handleSiteRequest(new Request('https://p.example/s/'), '/s/', store);
    expect((await get()).status).toBe(500);
    down = false;
    expect((await get()).status).toBe(200);
  });
});
