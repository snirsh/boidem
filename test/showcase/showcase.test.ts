import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveDeviceKey, mintToken } from '../../src/auth/token.js';
import { type DeployDeps, handleDeployRequest } from '../../src/deploy.js';
import {
  buildShowcase,
  INDEX_KEY,
  MEMO_MS,
  REBUILD_MS,
  type Showcase,
  showcaseReader,
} from '../../src/showcase/showcase.js';
import { memoryStore, type MemoryStore } from '../../src/storage/memory.js';
import type { ObjectStore } from '../../src/storage/store.js';
import { sha256, site } from '../serve/fixtures.js';

const HTML = 'text/html; charset=utf-8';
const NOW = Date.UTC(2026, 10, 23, 12);
const page = (head: string) => ({
  body: `<!doctype html><html><head>${head}</head><body>x</body></html>\n`,
  contentType: HTML,
});
const SEED = {
  ...site('hi', {
    'index.html': page(
      '<title>boidem · where sites live</title><meta name="description" content="Sites in the attic.">',
    ),
  }),
  ...site('specimen', {
    'index.html': page('<title>The specimen</title>'),
    'still.webp': { body: 'webp-bytes', contentType: 'image/webp' },
  }),
  ...site('secret', { 'index.html': page('<title>Private diary</title>') }, 'private'),
  ...site('quiet', { 'index.html': page('<title>Unlisted thing</title>') }, 'public', { listed: false }),
};

const read = (store: MemoryStore, key: string) => JSON.parse(new TextDecoder().decode(store.read(key)));
const slugsOf = (showcase: Showcase | null) => showcase?.sites.map((s) => s.slug);
const writes = (store: MemoryStore) => store.calls.filter((c) => !c.startsWith('get ') && !c.startsWith('list '));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('building the showcase from the published data', () => {
  it('lists only public, listed sites and backfills their cards from the stored blobs', async () => {
    const store = memoryStore(SEED);
    const showcase = await buildShowcase(store, NOW);
    expect(showcase.sites).toStrictEqual([
      {
        slug: 'hi',
        title: 'boidem · where sites live',
        description: 'Sites in the attic.',
        image: null,
        deployedAt: '2026-11-01T00:00:00Z',
      },
      {
        slug: 'specimen',
        title: 'The specimen',
        description: null,
        image: 'still.webp',
        deployedAt: '2026-11-01T00:00:00Z',
      },
    ]);
    // The backfill writes only derived cards: no slug, deployment or blob is rewritten and nothing is deleted.
    expect(writes(store).every((c) => /^put cards\/(hi|specimen)\/[0-9a-f]{64}\.json$/.test(c))).toBe(true);
    expect(writes(store)).toHaveLength(2);
  });

  it('reads the stored card instead of the blobs once it exists', async () => {
    const store = memoryStore(SEED);
    await buildShowcase(store, NOW);
    store.calls.length = 0;
    await buildShowcase(store, NOW);
    expect(store.calls.filter((c) => c.startsWith('get blobs/') || c.startsWith('get deployments/'))).toStrictEqual([]);
    expect(writes(store)).toStrictEqual([]);
  });

  it('leaves out a site whose record or deployment is broken and keeps the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = memoryStore({
      ...SEED,
      'slugs/broken.json': '{nope',
      'slugs/gone.json': JSON.stringify({ ...read(memoryStore(SEED), 'slugs/hi.json'), current: 'f'.repeat(64) }),
    });
    expect(slugsOf(await buildShowcase(store, NOW))).toStrictEqual(['hi', 'specimen']);
  });
});

describe('showcaseReader', () => {
  it('builds and writes the index once when it is missing, then serves from memory', async () => {
    const store = memoryStore(SEED);
    let now = NOW;
    const reader = showcaseReader(store, { now: () => now });
    expect(slugsOf(await reader.read())).toStrictEqual(['hi', 'specimen']);
    expect(read(store, INDEX_KEY)).toMatchObject({ v: 1, builtAt: new Date(NOW).toISOString() });
    expect(store.calls.filter((c) => c.startsWith('list '))).toStrictEqual(['list slugs/']);

    store.calls.length = 0;
    now += MEMO_MS - 1;
    await reader.read();
    expect(store.calls).toStrictEqual([]);

    now += 2;
    await reader.read();
    expect(store.calls).toStrictEqual([`get ${INDEX_KEY}`]);
  });

  it('shares one load between concurrent requests', async () => {
    const store = memoryStore(SEED);
    const reader = showcaseReader(store, { now: () => NOW });
    await Promise.all([reader.read(), reader.read(), reader.read()]);
    expect(store.calls.filter((c) => c === 'list slugs/')).toHaveLength(1);
  });

  it('rebuilds an index older than the rebuild interval, and a stale or malformed one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [index, expected] of [
      [{ v: 1, builtAt: new Date(NOW - REBUILD_MS).toISOString(), sites: [] }, 1],
      [{ v: 1, builtAt: new Date(NOW - REBUILD_MS + 1).toISOString(), sites: [] }, 0],
      [{ v: 1, stale: true }, 1],
      [{ v: 1, builtAt: 'x', sites: [{ slug: '../x' }] }, 1],
      ['not json', 1],
    ] as const) {
      const store = memoryStore({ ...SEED, [INDEX_KEY]: typeof index === 'string' ? index : JSON.stringify(index) });
      const showcase = await showcaseReader(store, { now: () => NOW }).read();
      expect(store.calls.filter((c) => c === 'list slugs/')).toHaveLength(expected);
      if (expected) expect(slugsOf(showcase)).toStrictEqual(['hi', 'specimen']);
    }
  });

  it('refuses an index entry whose image would not serve from its own slug', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const builtAt = new Date(NOW).toISOString();
    for (const image of ['../x.png', 'a/%2e%2e/b.png', '//evil.example/x.png'.slice(2)]) {
      const sites = [{ slug: 'hi', title: 't', description: null, image, deployedAt: builtAt }];
      const store = memoryStore({ ...SEED, [INDEX_KEY]: JSON.stringify({ v: 1, builtAt, sites }) });
      const showcase = await showcaseReader(store, { now: () => NOW }).read();
      if (image.startsWith('evil.example')) expect(showcase?.sites[0]?.image).toBe(image);
      else expect(store.calls).toContain('list slugs/');
    }
  });

  it('returns null when the store fails and nothing was loaded, and the last good showcase after that', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = memoryStore(SEED);
    let failing = true;
    const flaky: ObjectStore = {
      ...store,
      get: (key) => (failing ? Promise.reject(new Error('R2 down')) : store.get(key)),
    };
    let now = NOW;
    const reader = showcaseReader(flaky, { now: () => now });
    expect(await reader.read()).toBeNull();
    failing = false;
    expect(slugsOf(await reader.read())).toStrictEqual(['hi', 'specimen']);
    failing = true;
    now += MEMO_MS;
    expect(slugsOf(await reader.read())).toStrictEqual(['hi', 'specimen']);
  });

  it('falls back to the degraded state when every rebuild loses its write', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = memoryStore(SEED);
    const contended: ObjectStore = { ...store, putJson: async () => 'precondition-failed' };
    expect(await showcaseReader(contended, { now: () => NOW }).read()).toBeNull();
    expect(store.calls.filter((c) => c === 'list slugs/')).toHaveLength(3);
  });

  it('never serves a snapshot whose index write failed, since it may have lost to a finalize', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = memoryStore(SEED);
    let failing = true;
    const flaky: ObjectStore = {
      ...store,
      putJson: (...args) => (failing ? Promise.reject(new Error('R2 PUT failed')) : store.putJson(...args)),
    };
    let now = NOW;
    const reader = showcaseReader(flaky, { now: () => now });
    expect(await reader.read()).toBeNull();
    failing = false;
    now += MEMO_MS;
    expect(slugsOf(await reader.read())).toStrictEqual(['hi', 'specimen']);
  });

  it('treats an oversized index object as unusable and rebuilds without reading it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = memoryStore({ ...SEED, [INDEX_KEY]: `{"v":1,"pad":"${'x'.repeat(1024 * 1024)}"}` });
    expect(slugsOf(await showcaseReader(store, { now: () => NOW }).read())).toStrictEqual(['hi', 'specimen']);
    expect(read(store, INDEX_KEY).sites).toHaveLength(2);
  });
});

// Deploys through the real propose and finalize handlers.
const master = randomBytes(32);
const DEVICES = JSON.stringify({ laptop: { name: 'Laptop', createdAt: '2026-11-01T00:00:00Z', revoked: false } });

async function deploy(
  deps: DeployDeps & { store: MemoryStore },
  slug: string,
  files: Record<string, string>,
  extra: Record<string, unknown> = {},
) {
  const entries = Object.entries(files).map(([path, body]) => ({
    path,
    type: 'file',
    size: Buffer.byteLength(body),
    sha256: sha256(body),
  }));
  const call = async (path: string, body: Record<string, unknown>) => {
    const auth = mintToken(
      deriveDeviceKey(master, 'laptop'),
      { deviceId: 'laptop', slug, action: 'deploy' },
      { now: NOW },
    );
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${auth}` };
    const res = await handleDeployRequest(
      new Request('https://ignored.example/', { method: 'POST', headers, body: JSON.stringify(body) }),
      path,
      deps,
    );
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const proposed = await call('/_b/api/deploy', {
    slug,
    kind: 'site',
    files: entries,
    tarSha256: sha256('tar'),
    ...extra,
  });
  expect(proposed.status).toBe(200);
  const bodies = new Map(Object.values(files).map((body) => [sha256(body), new TextEncoder().encode(body)]));
  for (const u of proposed.json.upload ?? [])
    expect(deps.store.upload(u.url, bodies.get(u.sha256)!, u.headers['content-type'])).toBe(200);
  const finalized = await call('/_b/api/deploy/finalize', {
    slug,
    kind: 'site',
    files: entries,
    ticket: proposed.json.ticket,
  });
  expect(finalized.status).toBe(200);
  return finalized.json;
}

const html = (title: string, more = '') =>
  `<!doctype html><html><head><title>${title}</title>${more}</head><body></body></html>\n`;

describe('finalize keeps the showcase current', () => {
  async function setup() {
    const store = memoryStore({ 'devices.json': DEVICES, ...SEED });
    const deps = { masterKey: master, store, now: () => NOW };
    // Today's prod: the index exists once the home page has been read.
    await showcaseReader(store, { now: () => NOW }).read();
    const index = () => read(store, INDEX_KEY) as Showcase;
    return { store, deps, index };
  }

  it('adds a new public site with its og:image card, and leaves private and unlisted ones out', async () => {
    const { deps, index } = await setup();
    await deploy(
      deps,
      'fresh',
      { 'index.html': html('Fresh', '<meta property="og:image" content="/fresh/shot.png">'), 'shot.png': 'png' },
      { visibility: 'public' },
    );
    await deploy(deps, 'hidden', { 'index.html': html('Hidden') }, { visibility: 'private' });
    await deploy(deps, 'aside', { 'index.html': html('Aside') }, { visibility: 'public', listed: false });
    await deploy(deps, 'default', { 'index.html': html('Default') });
    expect(index().sites.map((s) => s.slug)).toStrictEqual(['fresh', 'hi', 'specimen']);
    expect(index().sites[0]).toStrictEqual({
      slug: 'fresh',
      title: 'Fresh',
      description: null,
      image: 'shot.png',
      deployedAt: new Date(NOW).toISOString(),
    });
  });

  it('follows a site that is unlisted, kept unlisted across a redeploy, relisted, then made private', async () => {
    const { store, deps, index } = await setup();
    const listed = () => index().sites.some((s) => s.slug === 'x');
    const record = () => read(store, 'slugs/x.json');
    const first = await deploy(deps, 'x', { 'index.html': html('One') }, { visibility: 'public' });
    expect([listed(), record().listed]).toStrictEqual([true, true]);
    const second = await deploy(deps, 'x', { 'index.html': html('Two') }, { replace: first.deployId, listed: false });
    expect([listed(), record().listed]).toStrictEqual([false, false]);
    const third = await deploy(deps, 'x', { 'index.html': html('Three') }, { replace: second.deployId });
    expect([listed(), record().listed]).toStrictEqual([false, false]);
    const fourth = await deploy(deps, 'x', { 'index.html': html('Four') }, { replace: third.deployId, listed: true });
    expect([listed(), index().sites.find((s) => s.slug === 'x')?.title]).toStrictEqual([true, 'Four']);
    await deploy(deps, 'x', { 'index.html': html('Five') }, { replace: fourth.deployId, visibility: 'private' });
    expect(listed()).toBe(false);
  });

  it('applies a new setting to an unchanged redeploy instead of calling it unchanged', async () => {
    const { store, deps, index } = await setup();
    const files = { 'index.html': html('Same') };
    const first = await deploy(deps, 'x', files, { visibility: 'public' });
    const unlisted = await deploy(deps, 'x', files, { replace: first.deployId, listed: false });
    expect(unlisted.deployId).toBe(first.deployId);
    expect(read(store, 'slugs/x.json')).toMatchObject({
      current: first.deployId,
      previous: [],
      listed: false,
      visibility: 'public',
    });
    expect(index().sites.map((s) => s.slug)).not.toContain('x');
    await deploy(deps, 'x', files, { replace: first.deployId, visibility: 'private', listed: true });
    expect(read(store, 'slugs/x.json')).toMatchObject({
      current: first.deployId,
      previous: [],
      listed: true,
      visibility: 'private',
    });
  });

  it('rejects a listed value that is not a boolean', async () => {
    const { deps } = await setup();
    const auth = mintToken(
      deriveDeviceKey(master, 'laptop'),
      { deviceId: 'laptop', slug: 'x', action: 'deploy' },
      { now: NOW },
    );
    const body = { slug: 'x', kind: 'site', files: [], tarSha256: sha256('tar'), listed: 'no' };
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${auth}` };
    const res = await handleDeployRequest(
      new Request('https://i.example/', { method: 'POST', headers, body: JSON.stringify(body) }),
      '/_b/api/deploy',
      deps,
    );
    expect([res.status, await res.json()]).toStrictEqual([400, { error: 'listed must be a boolean' }]);
  });

  it('does not create a partial index when none exists yet', async () => {
    const store = memoryStore({ 'devices.json': DEVICES, ...SEED });
    await deploy(
      { masterKey: master, store, now: () => NOW },
      'fresh',
      { 'index.html': html('Fresh') },
      { visibility: 'public' },
    );
    expect(read(store, INDEX_KEY)).toStrictEqual({ v: 1, stale: true });
    expect(slugsOf(await showcaseReader(store, { now: () => NOW }).read())).toStrictEqual(['fresh', 'hi', 'specimen']);
  });

  it('never fails the deploy when the card or the index cannot be written', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { store, deps } = await setup();
    const putJson = store.putJson;
    store.putJson = (key, json, condition) =>
      key.startsWith('cards/') || key === INDEX_KEY
        ? Promise.reject(new Error('R2 PUT failed'))
        : putJson(key, json, condition);
    const json = await deploy(deps, 'fresh', { 'index.html': html('Fresh') }, { visibility: 'public' });
    expect(json.url).toBe('https://boidem.snirsh.codes/fresh/');
    expect(errors).toHaveBeenCalled();
  });

  it('keeps a finalize that lands while a rebuild is running', async () => {
    const { store, deps, index } = await setup();
    const reader = showcaseReader(store, { now: () => NOW + REBUILD_MS });
    let raced = false;
    store.beforePut = async (key) => {
      if (key !== INDEX_KEY || raced) return;
      raced = true;
      await deploy(deps, 'late', { 'index.html': html('Late') }, { visibility: 'public' });
    };
    // The rebuild listed slugs before "late" existed; its write loses to the finalize's, and it reads again
    // instead of serving the snapshot that lost.
    expect(slugsOf(await reader.read())).toContain('late');
    expect(index().sites.map((s) => s.slug)).toContain('late');
  });

  it('lets the newer of two overlapping finalizes on one slug win the index', async () => {
    const { store, deps, index } = await setup();
    const first = await deploy(deps, 'x', { 'index.html': html('One') }, { visibility: 'public' });
    // Right after the older finalize ("Two") reads the slug record for its index entry, a newer one ("Three") runs
    // to completion. "Two" must not then write its stale entry over "Three".
    let armed = false;
    const { get, putJson } = store;
    store.putJson = (key, json, condition) => {
      if (key.startsWith('cards/x/') && json.includes('"title":"Two"')) armed = true;
      return putJson(key, json, condition);
    };
    store.get = async (key) => {
      const object = await get(key);
      if (armed && key === 'slugs/x.json') {
        armed = false;
        await deploy(deps, 'x', { 'index.html': html('Three') }, { replace: 'force' });
      }
      return object;
    };
    await deploy(deps, 'x', { 'index.html': html('Two') }, { replace: first.deployId });
    expect(index().sites.find((s) => s.slug === 'x')?.title).toBe('Three');
  });

  it.each([
    ['missing', undefined],
    ['stale', '{"v":1,"stale":true}'],
  ])('never republishes a site made private while a rebuild over a %s index was reading', async (_, index) => {
    const store = memoryStore({ 'devices.json': DEVICES, ...SEED, ...(index ? { [INDEX_KEY]: index } : {}) });
    const deps = { masterKey: master, store, now: () => NOW };
    const first = await deploy(deps, 'x', { 'index.html': html('Public') }, { visibility: 'public' });
    // The rebuild reads x as public, then x goes private before the rebuild writes the index.
    let raced = false;
    const { get } = store;
    store.get = async (key) => {
      const object = await get(key);
      if (!raced && key === 'slugs/x.json' && store.calls.includes('list slugs/')) {
        raced = true;
        await deploy(
          deps,
          'x',
          { 'index.html': html('Private now') },
          { replace: first.deployId, visibility: 'private' },
        );
      }
      return object;
    };
    const served = await showcaseReader(store, { now: () => NOW }).read();
    expect(slugsOf(served) ?? []).not.toContain('x');
    store.get = get;
    expect(slugsOf(await showcaseReader(store, { now: () => NOW }).read())).not.toContain('x');
  });

  it('marks the index stale when it keeps changing, so the next read rebuilds it', async () => {
    const { store, deps } = await setup();
    const putJson = store.putJson;
    store.putJson = (key, json, condition) =>
      key === INDEX_KEY && condition ? Promise.resolve('precondition-failed') : putJson(key, json, condition);
    await deploy(deps, 'fresh', { 'index.html': html('Fresh') }, { visibility: 'public' });
    expect(read(store, INDEX_KEY)).toStrictEqual({ v: 1, stale: true });
    store.putJson = putJson;
    expect(slugsOf(await showcaseReader(store, { now: () => NOW }).read())).toContain('fresh');
  });
});
