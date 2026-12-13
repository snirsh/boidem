import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { deriveDeviceKey, mintToken, seal } from '../src/auth/token.js';
import { type DeployDeps, deployDepsFromEnv, handleDeployRequest, MAX_BODY_BYTES } from '../src/deploy.js';
import { handleSiteRequest } from '../src/serve/site.js';
import { memoryStore, type MemoryStore } from '../src/storage/memory.js';
import { createSiteStore, parseSlugRecord } from '../src/storage/store.js';
import { APP_SECURITY, pick, SITE_SECURITY } from './serve/fixtures.js';

const master = randomBytes(32);
const NOW = Date.UTC(2026, 10, 22, 12);
const DAY_KEY = 'stats/2026-11-22.json';
const PROPOSE = '/_b/api/deploy';
const FINALIZE = '/_b/api/deploy/finalize';
const DEVICES = {
  laptop: { name: 'Laptop', createdAt: '2026-11-01T00:00:00Z', revoked: false },
  old: { name: 'Old phone', createdAt: '2026-10-01T00:00:00Z', revoked: true },
};
const INDEX = '<!doctype html><title>hi</title>\n';

type Files = Record<string, string>;
type Json = Record<string, any>;
type Reply = { status: number; json: Json; headers: Headers };

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const entries = (files: Files) =>
  Object.entries(files).map(([path, body]) => ({
    path,
    type: 'file',
    size: Buffer.byteLength(body),
    sha256: sha256(body),
  }));

function setup(seed: Record<string, string> = {}, devices: unknown = DEVICES) {
  const store = memoryStore(devices === null ? seed : { 'devices.json': JSON.stringify(devices), ...seed });
  const clock = { now: NOW };
  const deps = { masterKey: master, store, now: () => clock.now } satisfies DeployDeps;
  return { store, deps, clock };
}

function token({ slug = 's', deviceId = 'laptop', now = NOW, key = deriveDeviceKey(master, deviceId) } = {}): string {
  return mintToken(key, { deviceId, slug, action: 'deploy' }, { now });
}

async function call(
  deps: DeployDeps | null,
  path: string,
  body: unknown,
  {
    auth = token({ slug: (body as Json)?.slug }),
    headers = {},
    method = 'POST',
  }: { auth?: string | null; headers?: Record<string, string>; method?: string } = {},
): Promise<Reply> {
  const init: RequestInit = {
    method,
    headers: {
      'content-type': 'application/json',
      ...(auth === null ? {} : { authorization: `Bearer ${auth}` }),
      ...headers,
    },
  };
  if (method !== 'GET' && method !== 'HEAD') init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await handleDeployRequest(new Request('https://ignored.example/', init), path, deps);
  return { status: res.status, json: (await res.json()) as Json, headers: res.headers };
}

const proposal = (slug: string, files: Files, extra: Json = {}) => ({
  slug,
  kind: 'site',
  files: entries(files),
  tarSha256: sha256('tar'),
  ...extra,
});

function uploadAll(
  store: MemoryStore,
  files: Files,
  upload: Json[],
  tamper: (bytes: Uint8Array) => Uint8Array = (b) => b,
) {
  const byHash = new Map(Object.values(files).map((body) => [sha256(body), new TextEncoder().encode(body)]));
  for (const u of upload) {
    const bytes = tamper(byHash.get(u.sha256)!);
    expect(store.upload(u.url, bytes, u.headers['content-type'])).toBe(200);
  }
}

type TestDeps = ReturnType<typeof setup>['deps'];

async function deploy(deps: TestDeps, slug: string, files: Files, extra: Json = {}) {
  const proposed = await call(deps, PROPOSE, proposal(slug, files, extra));
  expect(proposed.status).toBe(200);
  uploadAll(deps.store, files, proposed.json.upload ?? []);
  const finalized = await call(deps, FINALIZE, {
    slug,
    kind: 'site',
    files: entries(files),
    ticket: proposed.json.ticket,
  });
  return { proposed, finalized };
}

const slugRecord = (store: MemoryStore, slug = 's') => {
  const bytes = store.read(`slugs/${slug}.json`);
  return bytes && parseSlugRecord(JSON.parse(new TextDecoder().decode(bytes)));
};
const readJson = (store: MemoryStore, key: string) => JSON.parse(new TextDecoder().decode(store.read(key)));

describe('deploy API configuration', () => {
  const env = {
    UPLOAD_HMAC_KEY: master.toString('base64'),
    R2_ACCOUNT_ID: 'acct',
    R2_BUCKET: 'boidem',
    R2_ACCESS_KEY_ID: 'AKIDFAKE',
    R2_SECRET_ACCESS_KEY: 'fake-secret-for-tests',
  };

  it.each([
    ['UPLOAD_HMAC_KEY is missing', { UPLOAD_HMAC_KEY: undefined }],
    ['UPLOAD_HMAC_KEY is under 32 bytes', { UPLOAD_HMAC_KEY: randomBytes(31).toString('base64') }],
    ['R2_SECRET_ACCESS_KEY is missing', { R2_SECRET_ACCESS_KEY: undefined }],
    ['R2_BUCKET is empty', { R2_BUCKET: '' }],
  ])('fails closed with 503 and no storage calls when %s', async (_, override) => {
    const fetches: string[] = [];
    const deps = deployDepsFromEnv({ ...env, ...override }, async (input) => {
      fetches.push(String(input));
      return new Response(null, { status: 500 });
    });
    expect(deps).toBeNull();
    for (const path of [PROPOSE, FINALIZE, '/_b/api/other']) {
      const res = await call(deps, path, proposal('s', { 'index.html': INDEX }));
      expect(res.status).toBe(503);
      expect(res.json).toStrictEqual({ error: 'not configured' });
      expect(pick(res.headers, Object.keys(APP_SECURITY))).toStrictEqual(APP_SECURITY);
    }
    expect(fetches).toStrictEqual([]);
  });

  it('builds a store when every variable is set', () => {
    expect(deployDepsFromEnv(env)).not.toBeNull();
  });
});

describe('deploy API request guards', () => {
  it('refuses a request that carries an Origin header, including the sandbox null origin', async () => {
    const { deps, store } = setup();
    for (const origin of ['null', 'https://boidem.snirsh.codes']) {
      const res = await call(deps, PROPOSE, proposal('s', { 'index.html': INDEX }), { headers: { origin } });
      expect(res.status).toBe(403);
    }
    expect(store.calls).toStrictEqual([]);
  });

  it.each(['GET', 'PUT', 'DELETE', 'OPTIONS'])('answers %s with 405 and Allow: POST', async (method) => {
    const { deps, store } = setup();
    const res = await call(deps, PROPOSE, {}, { method });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(store.calls).toStrictEqual([]);
  });

  it('requires a JSON content type', async () => {
    const { deps } = setup();
    const res = await call(deps, PROPOSE, proposal('s', { 'index.html': INDEX }), {
      headers: { 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(415);
  });

  it('refuses a body over the cap', async () => {
    const { deps, store } = setup();
    const res = await call(deps, PROPOSE, JSON.stringify({ slug: 's', pad: 'x'.repeat(MAX_BODY_BYTES) }));
    expect(res.status).toBe(413);
    expect(store.calls).toStrictEqual([]);
  });

  it('answers an unknown /_b/api path with a JSON 404 carrying the app headers', async () => {
    const { deps } = setup();
    const res = await call(deps, '/_b/api/deploy/', proposal('s', { 'index.html': INDEX }));
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(pick(res.headers, Object.keys(APP_SECURITY))).toStrictEqual(APP_SECURITY);
  });

  it.each(['_b', 'api', 'Upper', '-lead', 'a'.repeat(64)])('refuses the slug %s', async (slug) => {
    const { deps } = setup();
    const res = await call(deps, PROPOSE, proposal(slug, { 'index.html': INDEX }));
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid slug');
  });
});

describe('deploy API device tokens', () => {
  const body = proposal('s', { 'index.html': INDEX });
  const otherMaster = randomBytes(32);
  const tamper = (t: string, fn: (payload: Json) => Json) => {
    const [payload, sig] = t.split('.') as [string, string];
    const changed = fn(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    return `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${sig}`;
  };
  const flipLast = (t: string) => t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A');
  const cases: [string, () => string | null, Record<string, unknown>?][] = [
    ['no token', () => null],
    ['an expired token', () => token({ now: NOW - 301_000 })],
    ['a token for another slug', () => token({ slug: 'other' })],
    [
      'a token for another action',
      () =>
        seal(deriveDeviceKey(master, 'laptop'), {
          v: 1,
          deviceId: 'laptop',
          slug: 's',
          action: 'publish',
          iat: NOW / 1000,
          exp: NOW / 1000 + 60,
          nonce: 'n'.repeat(22),
        }),
    ],
    ['a tampered payload', () => tamper(token({ slug: 'other' }), (p) => ({ ...p, slug: 's' }))],
    ['a tampered signature', () => flipLast(token())],
    ['a token signed with another server key', () => token({ key: deriveDeviceKey(otherMaster, 'laptop') })],
    ['a token signed with another device key', () => token({ key: deriveDeviceKey(master, 'old') })],
    ['an unknown device', () => token({ deviceId: 'ghost' })],
    ['a revoked device', () => token({ deviceId: 'old' })],
    ['a token whose device id was swapped', () => tamper(token(), (p) => ({ ...p, deviceId: 'old' }))],
    ['a malformed token', () => 'not-a-token'],
  ];

  it.each(cases)('answers %s with a uniform 401', async (_, make) => {
    const { deps, store } = setup();
    const res = await call(deps, PROPOSE, body, { auth: make() });
    expect(res.status).toBe(401);
    expect(res.json).toStrictEqual({ error: 'unauthorized' });
    expect(store.calls.filter((c) => !c.startsWith('get devices.json'))).toStrictEqual([]);
  });

  it('refuses every device when devices.json does not exist', async () => {
    const { deps } = setup({}, null);
    expect((await call(deps, PROPOSE, body)).status).toBe(401);
  });

  it('refuses tokens for finalize the same way', async () => {
    const { deps } = setup();
    const res = await call(
      deps,
      FINALIZE,
      { slug: 's', kind: 'site', files: body.files, ticket: 'x' },
      { auth: token({ deviceId: 'old' }) },
    );
    expect(res.status).toBe(401);
  });
});

describe('propose', () => {
  it('presigns staging uploads only for blobs that are not stored yet', async () => {
    const files = { 'index.html': INDEX, 'a.css': 'a{}', 'b.js': 'b()' };
    const { deps } = setup({ [`blobs/${sha256(INDEX)}`]: INDEX });
    const res = await call(deps, PROPOSE, proposal('s', files));
    expect(res.status).toBe(200);
    const { deployId, upload } = res.json;
    expect(deployId).toMatch(/^[0-9a-f]{64}$/);
    expect(upload.map((u: Json) => u.sha256).sort()).toStrictEqual([sha256('a{}'), sha256('b()')].sort());
    const css = upload.find((u: Json) => u.sha256 === sha256('a{}'));
    expect(css.headers).toStrictEqual({ 'content-type': 'text/css; charset=utf-8', 'content-length': '3' });
    expect(new URL(css.url).searchParams.get('key')).toBe(`staging/${deployId}/${sha256('a{}')}`);
    expect(typeof res.json.ticket).toBe('string');
  });

  it('refuses md deploys as not yet supported', async () => {
    const { deps } = setup();
    const res = await call(deps, PROPOSE, { ...proposal('s', { 'index.md': '# hi' }), kind: 'md' });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/not supported yet/);
  });

  const big = 100 * 1024 * 1024;
  const index = { path: 'index.html', type: 'file', size: 1, sha256: sha256('x') };
  it.each([
    ['a .. segment', [index, { ...index, path: 'a/../index.html' }], 'bad-path'],
    ['a leading slash', [index, { ...index, path: '/etc/passwd' }], 'bad-path'],
    ['a backslash', [index, { ...index, path: 'a\\b.html' }], 'bad-path'],
    ['a NUL byte', [index, { ...index, path: 'a\u0000.html' }], 'bad-path'],
    ['a duplicate path', [index, { ...index, path: './index.html' }], 'duplicate-path'],
    ['a case collision', [index, { ...index, path: 'A.html' }, { ...index, path: 'a.html' }], 'path-collision'],
    ['a file under a file', [index, { ...index, path: 'index.html/x' }], 'path-collision'],
    ['no root index.html', [{ ...index, path: 'sub/index.html' }], 'missing-index-html'],
    ['over 100 MiB in total', [index, { ...index, path: 'big.bin', size: big }], 'too-large'],
    ['a symlink entry', [index, { path: 'link', type: 'symlink', size: 0 }], 'unsupported-entry-type'],
    ['one hash listed with two sizes', [index, { ...index, path: 'b.html', size: 2 }], 'hash-size-conflict'],
  ])('rejects a manifest with %s', async (_, files, reason) => {
    const { deps, store } = setup();
    const res = await call(deps, PROPOSE, { slug: 's', kind: 'site', files, tarSha256: sha256('tar') });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: 'invalid manifest', reason });
    expect(store.calls).toStrictEqual(['get devices.json']);
  });

  it('refuses more than 10,000 entries', async () => {
    const { deps } = setup();
    const files = Array.from({ length: 10_001 }, (_, i) => ({ path: `d${i}`, type: 'dir', size: 0 }));
    const res = await call(deps, PROPOSE, { slug: 's', kind: 'site', files, tarSha256: sha256('tar') });
    expect(res.json).toMatchObject({ error: 'invalid manifest', reason: 'too-many-entries' });
  });

  it('refuses a deploy over an existing slug unless replace names its current deployId', async () => {
    const { deps } = setup();
    const first = await deploy(deps, 's', { 'index.html': INDEX });
    const current = first.finalized.json.deployId;
    const next = { 'index.html': `${INDEX}v2` };
    const blind = await call(deps, PROPOSE, proposal('s', next));
    expect(blind.status).toBe(409);
    expect(blind.json.current).toBe(current);
    expect((await call(deps, PROPOSE, proposal('s', next, { replace: sha256('stale') }))).status).toBe(409);
    expect((await call(deps, PROPOSE, proposal('s', next, { replace: current }))).status).toBe(200);
    expect((await call(deps, PROPOSE, proposal('s', next, { replace: 'force' }))).status).toBe(200);
  });

  it('treats an identical redeploy as a no-op', async () => {
    const files = { 'index.html': INDEX, 'a.css': 'a{}' };
    const { deps, store } = setup();
    const first = await deploy(deps, 's', files);
    const before = store.read('slugs/s.json');
    store.calls.length = 0;
    const again = await call(deps, PROPOSE, proposal('s', files));
    expect(again.status).toBe(200);
    expect(again.json).toStrictEqual({
      deployId: first.finalized.json.deployId,
      url: 'https://boidem.snirsh.codes/s/',
      unchanged: true,
    });
    expect(store.calls.filter((c) => !c.startsWith('get '))).toStrictEqual([]);
    expect(store.read('slugs/s.json')).toStrictEqual(before);
  });

  it('asks a redeploy that changes 3 of 6 files for exactly 3 uploads', async () => {
    const files: Files = { 'index.html': INDEX };
    for (let i = 1; i < 6; i++) files[`f${i}.txt`] = `file ${i}`;
    const { deps } = setup();
    const first = await deploy(deps, 's', files);
    const changed = { ...files, 'index.html': `${INDEX}!`, 'f1.txt': 'one, changed', 'f2.txt': 'two, changed' };
    const res = await call(deps, PROPOSE, proposal('s', changed, { replace: first.finalized.json.deployId }));
    expect(res.json.upload.map((u: Json) => u.sha256).sort()).toStrictEqual(
      [sha256(`${INDEX}!`), sha256('one, changed'), sha256('two, changed')].sort(),
    );
  });

  it('refuses new deploys once the day has 200', async () => {
    const { deps } = setup({ [DAY_KEY]: JSON.stringify({ deploys: 200, bytesAdded: 0 }) });
    const res = await call(deps, PROPOSE, proposal('s', { 'index.html': INDEX }));
    expect(res.status).toBe(429);
  });

  it('refuses a deploy that would push tracked storage past 5 GiB', async () => {
    const { deps } = setup({ 'stats/total.json': JSON.stringify({ bytes: 5 * 1024 ** 3 - 10 }) });
    expect((await call(deps, PROPOSE, proposal('s', { 'index.html': INDEX }))).status).toBe(429);
    expect((await call(deps, PROPOSE, proposal('s', { 'index.html': 'tiny' }))).status).toBe(200);
  });
});

describe('finalize', () => {
  const files = { 'index.html': INDEX, 'a.css': 'a{}' };

  it('publishes a public site that the existing serve handler serves with the sandbox CSP', async () => {
    const { deps, store } = setup();
    const { proposed, finalized } = await deploy(deps, 's', files, { visibility: 'public' });
    expect(finalized.status).toBe(200);
    expect(finalized.json).toStrictEqual({ deployId: proposed.json.deployId, url: 'https://boidem.snirsh.codes/s/' });
    expect(store.keys().filter((k) => k.startsWith('staging/'))).toStrictEqual([]);
    const res = await handleSiteRequest(new Request('https://boidem.snirsh.codes/s/'), '/s/', createSiteStore(store));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(INDEX);
    expect(pick(res.headers, Object.keys(SITE_SECURITY))).toStrictEqual(SITE_SECURITY);
    expect(readJson(store, DAY_KEY)).toStrictEqual({ deploys: 1, bytesAdded: Buffer.byteLength(INDEX) + 3 });
    expect(readJson(store, 'stats/total.json')).toStrictEqual({ bytes: Buffer.byteLength(INDEX) + 3 });
  });

  it('serves every deployed file type under the sandbox, with the type taken from the path alone', async () => {
    const { deps, store } = setup();
    const evil = '<!doctype html><script>parent.document.cookie</script>';
    const deployed = {
      'index.html': INDEX,
      'song.mp3': 'ID3 not really audio',
      'doc.pdf': '%PDF-1.4\n',
      'evil.pdf': evil,
      'img.svg': `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
      'app.js': 'document.cookie',
    };
    expect((await deploy(deps, 's', deployed, { visibility: 'public' })).finalized.status).toBe(200);
    const served: Record<string, Record<string, string | null>> = {};
    for (const path of Object.keys(deployed)) {
      const res = await handleSiteRequest(
        new Request(`https://boidem.snirsh.codes/s/${path}`),
        `/s/${path}`,
        createSiteStore(store),
      );
      expect(res.status).toBe(200);
      served[path] = pick(res.headers, ['content-type', 'content-disposition', ...Object.keys(SITE_SECURITY)]);
    }
    const sandboxed = (type: string, disposition: string | null = null) => ({
      'content-type': type,
      'content-disposition': disposition,
      ...SITE_SECURITY,
    });
    expect(served).toStrictEqual({
      'index.html': sandboxed('text/html; charset=utf-8'),
      'song.mp3': sandboxed('audio/mpeg', 'attachment'),
      'doc.pdf': sandboxed('application/pdf'),
      'evil.pdf': sandboxed('application/pdf'),
      'img.svg': sandboxed('image/svg+xml; charset=utf-8'),
      'app.js': sandboxed('text/javascript; charset=utf-8'),
    });
  });

  it('makes a new slug private by default, which serves 404', async () => {
    const { deps, store } = setup();
    expect((await deploy(deps, 's', files)).finalized.status).toBe(200);
    expect(slugRecord(store)?.visibility).toBe('private');
    const res = await handleSiteRequest(new Request('https://boidem.snirsh.codes/s/'), '/s/', createSiteStore(store));
    expect(res.status).toBe(404);
  });

  it('keeps createdAt and the two most recent previous deployments across redeploys', async () => {
    const { deps, store, clock } = setup();
    const ids: string[] = [];
    for (let v = 0; v < 4; v++) {
      clock.now = NOW + v * 1000;
      const replace = ids.at(-1) ?? null;
      const { finalized } = await deploy(deps, 's', { 'index.html': `${INDEX}${v}` }, replace ? { replace } : {});
      expect(finalized.status).toBe(200);
      ids.push(finalized.json.deployId);
    }
    expect(slugRecord(store)).toMatchObject({
      current: ids[3],
      previous: [ids[2], ids[1]],
      createdAt: new Date(NOW).toISOString(),
      lastSeen: new Date(NOW + 3000).toISOString(),
    });
  });

  it('can be retried after it succeeded', async () => {
    const { deps } = setup();
    const { proposed } = await deploy(deps, 's', files);
    const retry = await call(deps, FINALIZE, {
      slug: 's',
      kind: 'site',
      files: entries(files),
      ticket: proposed.json.ticket,
    });
    expect(retry.status).toBe(200);
  });

  async function proposeOnly(deps: DeployDeps, slug: string, f: Files, extra: Json = {}) {
    const res = await call(deps, PROPOSE, proposal(slug, f, extra));
    expect(res.status).toBe(200);
    return res.json;
  }
  const finalizeWith = (deps: DeployDeps, ticket: string, f: Files = files, slug = 's') =>
    call(deps, FINALIZE, { slug, kind: 'site', files: entries(f), ticket });

  it('refuses when a blob was never uploaded, and the slug stays unset', async () => {
    const { deps, store } = setup();
    const { ticket } = await proposeOnly(deps, 's', files);
    const res = await finalizeWith(deps, ticket);
    expect(res.status).toBe(409);
    expect([sha256(INDEX), sha256('a{}')]).toContain(res.json.sha256);
    expect(store.read('slugs/s.json')).toBeUndefined();
  });

  it('refuses a stored blob whose size differs from the manifest', async () => {
    const { deps, store } = setup({ [`blobs/${sha256('a{}')}`]: 'a{} plus more' });
    const { ticket, upload } = await proposeOnly(deps, 's', files);
    uploadAll(store, files, upload);
    const res = await finalizeWith(deps, ticket);
    expect(res.status).toBe(422);
    expect(res.json.sha256).toBe(sha256('a{}'));
  });

  it('deletes staged bytes whose hash differs and never moves them into blobs/', async () => {
    const { deps, store } = setup();
    const { ticket, upload, deployId } = await proposeOnly(deps, 's', files);
    uploadAll(store, files, upload, (bytes) => bytes.map((b) => b ^ 1));
    const res = await finalizeWith(deps, ticket);
    expect(res.status).toBe(422);
    for (const body of Object.values(files)) {
      expect(store.read(`staging/${deployId}/${sha256(body)}`)).toBeUndefined();
      expect(store.read(`blobs/${sha256(body)}`)).toBeUndefined();
    }
    expect(store.read('slugs/s.json')).toBeUndefined();
  });

  it('never moves an existing pointer when verification fails', async () => {
    const { deps, store } = setup();
    const first = await deploy(deps, 's', files, { visibility: 'public' });
    const before = store.read('slugs/s.json');
    const next = { ...files, 'a.css': 'b{}' };
    const { ticket, upload } = await proposeOnly(deps, 's', next, { replace: first.finalized.json.deployId });
    uploadAll(store, next, upload, (bytes) => bytes.map((b) => b ^ 1));
    expect((await finalizeWith(deps, ticket, next)).status).toBe(422);
    expect(store.read('slugs/s.json')).toStrictEqual(before);
  });

  it('lets exactly one of two racing deploys win, and the loser gets 409', async () => {
    const { deps, store } = setup();
    const base = (await deploy(deps, 's', files)).finalized.json.deployId;
    const a = { ...files, 'a.css': 'a{color:red}' };
    const b = { ...files, 'a.css': 'a{color:blue}' };
    const pa = await proposeOnly(deps, 's', a, { replace: base });
    const pb = await proposeOnly(deps, 's', b, { replace: base });
    uploadAll(store, a, pa.upload);
    uploadAll(store, b, pb.upload);
    let winner: Reply | undefined;
    store.beforePut = async (key) => {
      if (key !== 'slugs/s.json') return;
      store.beforePut = undefined;
      winner = await finalizeWith(deps, pb.ticket, b);
    };
    const loser = await finalizeWith(deps, pa.ticket, a);
    expect(winner?.status).toBe(200);
    expect(loser.status).toBe(409);
    expect(slugRecord(store)).toMatchObject({ current: pb.deployId, previous: [base] });
  });

  it('rejects a tampered ticket, a ticket for another slug, an expired ticket, and a changed manifest', async () => {
    const { deps, clock } = setup();
    const { ticket } = await proposeOnly(deps, 's', files);
    const other = await proposeOnly(deps, 't', files);
    const [payload, sig] = ticket.split('.');
    const forged = JSON.parse(Buffer.from(payload, 'base64url').toString());
    forged.missingBitmap = '';
    const tampered = `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`;
    for (const res of [
      await finalizeWith(deps, tampered),
      await finalizeWith(deps, other.ticket),
      await finalizeWith(deps, ticket, { ...files, 'extra.txt': 'sneaky' }),
    ]) {
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('invalid ticket');
    }
    clock.now = NOW + 601_000;
    const late = await call(
      deps,
      FINALIZE,
      { slug: 's', kind: 'site', files: entries(files), ticket },
      { auth: token({ now: clock.now }) },
    );
    expect(late.json.error).toBe('invalid ticket');
  });

  it('refuses at finalize once the day reached its cap after propose', async () => {
    const { deps, store } = setup();
    const { ticket, upload } = await proposeOnly(deps, 's', files);
    uploadAll(store, files, upload);
    await store.putJson(DAY_KEY, JSON.stringify({ deploys: 200, bytesAdded: 0 }));
    expect((await finalizeWith(deps, ticket)).status).toBe(429);
    expect(store.read('slugs/s.json')).toBeUndefined();
  });
});

describe('deploy API internal errors', () => {
  const files = { 'index.html': INDEX };
  async function logged(deps: DeployDeps, body: unknown): Promise<string[]> {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await call(deps, PROPOSE, body)).json).toStrictEqual({ error: 'internal error' });
      return spy.mock.calls.map((args) => args.join(' '));
    } finally {
      spy.mockRestore();
    }
  }

  it('logs the failing step, error name, and message of a plain Error', async () => {
    const { deps } = setup();
    const broken = {
      ...deps.store,
      get: async () => Promise.reject(new Error('R2 GET response has no body or Content-Length')),
    };
    expect(await logged({ ...deps, store: broken }, proposal('s', files))).toStrictEqual([
      'deploy api: authorize: Error: R2 GET response has no body or Content-Length',
    ]);
    const { deps: malformed } = setup({ [DAY_KEY]: '{"deploys":"many"}' });
    expect(await logged(malformed, proposal('s', files))).toStrictEqual([
      'deploy api: propose: Error: malformed stats/2026-11-22.json',
    ]);
  });

  it('never logs a SyntaxError message, which can quote stored bytes', async () => {
    const { deps } = setup({ 'slugs/s.json': '{"current": "sk-secret-value' });
    expect(await logged(deps, proposal('s', files))).toStrictEqual(['deploy api: propose: SyntaxError']);
  });
});
