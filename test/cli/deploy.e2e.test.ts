import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cli, type Outbound, readTree, startServer, tempDir, writeTree } from './harness.js';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.close());

const machine = (deviceId: string) => ({
  XDG_CONFIG_HOME: tempDir(`cfg-${deviceId}`),
  BOIDEM_DEVICE_ID: deviceId,
  BOIDEM_DEVICE_KEY: server.deviceKey(deviceId).toString('base64url'),
});

const site = (version: string, changed = 0): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [
      i === 0 ? 'index.html' : `assets/f${i}.css`,
      `${i === 0 ? '<!doctype html><title>t</title>' : 'body{}'} file ${i} ${i < changed ? version : 'v1'}`,
    ]),
  );

const proposeBodies = (outbound: Outbound[]) =>
  outbound.filter((o) => o.url.endsWith('/_b/api/deploy')).map((o) => JSON.parse(o.body) as Record<string, unknown>);

describe('boidem deploy against the real API over the memory store', () => {
  const laptop = { env: {} as Record<string, string> };
  const dir = tempDir('blog');
  let firstDeployId = '';

  beforeAll(() => {
    laptop.env = machine('laptop');
  });

  it('first deploy uploads every blob, then the serve handler serves the site', async () => {
    writeTree(dir, site('v1'));
    const putsBefore = server.puts().length;
    const { code, stdout, stderr } = await cli(
      ['deploy', dir, '--slug', 'blog', '--public', '--base-url', server.origin],
      laptop.env,
    );
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toBe(
      `slug: blog\nuploaded 10 of 10 files (${bytes(site('v1'))} bytes), 0 deduped\nhttps://boidem.snirsh.codes/blog/\n`,
    );
    expect(server.puts().length - putsBefore).toBe(10);
    firstDeployId = server.pointer('blog')!.current;
    expect(await server.get('/blog/')).toStrictEqual({ status: 200, body: site('v1')['index.html'] });
    expect(await server.get('/blog/assets/f3.css')).toStrictEqual({ status: 200, body: site('v1')['assets/f3.css'] });
    const sites = JSON.parse(readFileSync(join(laptop.env.XDG_CONFIG_HOME!, 'boidem/sites.json'), 'utf8'));
    expect(sites).toStrictEqual({ [`${server.origin}/blog`]: firstDeployId });
  });

  it('a redeploy with 3 changed files uploads exactly 3 and sends the last deployId as replace', async () => {
    writeTree(dir, site('v2', 3));
    const putsBefore = server.puts().length;
    const { code, stdout, outbound } = await cli(
      ['deploy', dir, '--slug', 'blog', '--base-url', server.origin],
      laptop.env,
    );
    expect(code).toBe(0);
    const changedBytes = Object.values(site('v2', 3))
      .slice(0, 3)
      .reduce((n, s) => n + Buffer.byteLength(s), 0);
    expect(stdout).toContain(`uploaded 3 of 10 files (${changedBytes} bytes), 7 deduped\n`);
    expect(server.puts().length - putsBefore).toBe(3);
    expect(proposeBodies(outbound)[0]!.replace).toBe(firstDeployId);
    expect(server.pointer('blog')!.previous).toStrictEqual([firstDeployId]);
    expect(await server.get('/blog/')).toStrictEqual({ status: 200, body: site('v2', 3)['index.html'] });
  });

  it('an identical redeploy uploads nothing and reports unchanged', async () => {
    const putsBefore = server.puts().length;
    const pointer = server.pointer('blog');
    const { code, stdout, outbound } = await cli(
      ['deploy', dir, '--slug', 'blog', '--base-url', server.origin],
      laptop.env,
    );
    expect(code).toBe(0);
    expect(stdout).toBe('slug: blog\nunchanged\nhttps://boidem.snirsh.codes/blog/\n');
    expect(server.puts().length).toBe(putsBefore);
    expect(outbound.map((o) => new URL(o.url).pathname)).toStrictEqual(['/_b/api/deploy']);
    expect(server.pointer('blog')).toStrictEqual(pointer);
  });

  it("another machine's deploy over the slug gets the 409 message and leaves the pointer alone", async () => {
    const desktop = machine('desktop');
    const other = writeTree(tempDir('other'), { 'index.html': 'someone else' });
    const pointer = server.pointer('blog')!;
    const putsBefore = server.puts().length;
    const { code, stdout, stderr } = await cli(
      ['deploy', other, '--slug', 'blog', '--base-url', server.origin],
      desktop,
    );
    expect(code).toBe(1);
    expect(stdout).toBe('slug: blog\n');
    expect(stderr).toBe(
      `boidem: slug blog is owned by another deploy (current deployId ${pointer.current}).\n` +
        `To overwrite it, pass --replace ${pointer.current} (or --force).\n`,
    );
    expect(server.pointer('blog')).toStrictEqual(pointer);
    expect(server.puts().length).toBe(putsBefore);
    expect(await server.get('/blog/')).toStrictEqual({ status: 200, body: site('v2', 3)['index.html'] });
  });

  it('--replace with the current deployId, then --force, replace the site', async () => {
    const desktop = machine('desktop');
    const other = writeTree(tempDir('other'), { 'index.html': 'replaced' });
    const replaced = await cli(
      ['deploy', other, '--slug', 'blog', '--replace', server.pointer('blog')!.current, '--base-url', server.origin],
      desktop,
    );
    expect(replaced.code).toBe(0);
    expect(await server.get('/blog/')).toStrictEqual({ status: 200, body: 'replaced' });

    writeTree(other, { 'index.html': 'forced' });
    const forced = await cli(
      ['deploy', other, '--slug', 'blog', '--force', '--base-url', server.origin],
      machine('desktop'),
    );
    expect(forced.code).toBe(0);
    expect(proposeBodies(forced.outbound)[0]!.replace).toBe('force');
    expect(await server.get('/blog/')).toStrictEqual({ status: 200, body: 'forced' });
  });

  it('a single .html file deploys as kind html and is served as index.html', async () => {
    const file = join(writeTree(tempDir('one'), { 'Hello World.html': '<p>one file</p>' }), 'Hello World.html');
    const { code, stdout, outbound } = await cli(
      ['deploy', file, '--public', '--base-url', server.origin],
      machine('laptop'),
    );
    expect(code).toBe(0);
    expect(stdout).toMatch(/^slug: hello-world\nuploaded 1 of 1 files \(15 bytes\), 0 deduped\n/);
    expect(proposeBodies(outbound)[0]).toMatchObject({ kind: 'html', visibility: 'public' });
    expect(await server.get('/hello-world/')).toStrictEqual({ status: 200, body: '<p>one file</p>' });
  });

  it('counts files, so a duplicate file is reported as deduped', async () => {
    const twins = writeTree(tempDir('twins'), { 'index.html': 'same bytes', 'copy.html': 'same bytes' });
    const { code, stdout } = await cli(
      ['deploy', twins, '--slug', 'twins', '--base-url', server.origin],
      machine('laptop'),
    );
    expect(code).toBe(0);
    expect(stdout).toContain('uploaded 1 of 2 files (10 bytes), 1 deduped\n');
  });

  it('parallel deploys from one machine all land in sites.json', async () => {
    const env = machine('laptop');
    const slugs = Array.from({ length: 6 }, (_, i) => `par-${i}`);
    const results = await Promise.all(
      slugs.map((slug) =>
        cli(
          ['deploy', writeTree(tempDir(slug), { 'index.html': slug }), '--slug', slug, '--base-url', server.origin],
          env,
        ),
      ),
    );
    expect(results.map((r) => r.code)).toStrictEqual(slugs.map(() => 0));
    const sites = JSON.parse(readFileSync(join(env.XDG_CONFIG_HOME!, 'boidem/sites.json'), 'utf8'));
    expect(Object.keys(sites).sort()).toStrictEqual(slugs.map((s) => `${server.origin}/${s}`));
  });

  it('--unlisted keeps a public site off the home page, and --listed puts it back', async () => {
    const env = machine('laptop');
    const dir = writeTree(tempDir('aside'), { 'index.html': '<title>Aside</title>' });
    const first = await cli(
      ['deploy', dir, '--slug', 'aside', '--public', '--unlisted', '--base-url', server.origin],
      env,
    );
    expect(first.code).toBe(0);
    expect(proposeBodies(first.outbound)[0]).toMatchObject({ visibility: 'public', listed: false });
    expect(server.pointer('aside')).toMatchObject({ visibility: 'public', listed: false });
    expect(await server.get('/aside/')).toStrictEqual({ status: 200, body: '<title>Aside</title>' });
    expect((await server.get('/')).body).not.toContain('/aside/');

    writeTree(dir, { 'index.html': '<title>Aside, listed</title>' });
    const second = await cli(['deploy', dir, '--slug', 'aside', '--listed', '--base-url', server.origin], env);
    expect(second.code).toBe(0);
    expect(server.pointer('aside')).toMatchObject({ visibility: 'public', listed: true });
    expect((await server.get('/')).body).toContain('<a href="/aside/">Aside, listed</a>');
  });

  it('refuses --unlisted together with --listed', async () => {
    const dir = writeTree(tempDir('both'), { 'index.html': 'x' });
    const { code, stderr } = await cli(
      ['deploy', dir, '--unlisted', '--listed', '--base-url', server.origin],
      machine('laptop'),
    );
    expect([code, stderr]).toStrictEqual([2, 'boidem: pass --unlisted or --listed, not both\n']);
  });

  it('deploys private by default: the server keeps the site off the public route', async () => {
    const quiet = writeTree(tempDir('quiet'), { 'index.html': 'hidden' });
    const { code, outbound } = await cli(
      ['deploy', quiet, '--slug', 'quiet', '--base-url', server.origin],
      machine('laptop'),
    );
    expect(code).toBe(0);
    expect(proposeBodies(outbound)[0]!.visibility).toBeNull();
    expect(server.pointer('quiet')!.visibility).toBe('private');
    expect((await server.get('/quiet/')).status).toBe(404);
    expect((await server.get('/')).body).not.toContain('/quiet/');
  });
});

describe('auth hygiene', () => {
  it('the device key and tokens never reach output, URLs, bodies, the manifest, or files under the site dir', async () => {
    const env = machine('laptop');
    const key = server.deviceKey('laptop');
    const dir = writeTree(tempDir('hygiene'), { 'index.html': 'clean', 'a/b.txt': 'b' });
    const before = readTree(dir);
    const seenBefore = server.seen.length;
    const runs = [
      await cli(['deploy', dir, '--slug', 'hygiene', '--base-url', server.origin], env),
      await cli(
        ['deploy', writeTree(dir, { 'a/b.txt': 'changed' }), '--slug', 'hygiene', '--base-url', server.origin],
        env,
      ),
    ];
    for (const r of runs) expect(r.code).toBe(0);
    const outbound = runs.flatMap((r) => r.outbound);
    const tokens = outbound.flatMap((o) =>
      o.headers.authorization ? [o.headers.authorization.replace(/^Bearer /, '')] : [],
    );
    expect(tokens).toHaveLength(4);
    expect(new Set(tokens).size).toBe(4);
    for (const token of tokens) {
      const payload = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'));
      expect(payload).toMatchObject({ deviceId: 'laptop', slug: 'hygiene', action: 'deploy' });
      expect(payload.exp - payload.iat).toBe(600);
    }
    const secrets = [
      key.toString('base64url'),
      key.toString('base64'),
      key.toString('hex'),
      server.masterKey.toString('base64'),
      ...tokens,
    ];
    const serverSeen = server.seen.slice(seenBefore);
    const surfaces = {
      output: runs.map((r) => r.stdout + r.stderr).join('\n'),
      urls: [...outbound.map((o) => o.url), ...serverSeen.map((s) => s.url)].join('\n'),
      bodies: [...outbound.map((o) => o.body), ...serverSeen.map((s) => s.body)].join('\n'),
      siteFiles: JSON.stringify(readTree(dir)),
      configFiles: JSON.stringify(readTree(env.XDG_CONFIG_HOME)),
      storedObjects: server.store
        .keys()
        .map((k) => `${k}\n${Buffer.from(server.store.read(k)!).toString('latin1')}`)
        .join('\n'),
    };
    for (const [surface, text] of Object.entries(surfaces)) {
      for (const secret of secrets) expect(text.includes(secret), `${surface} contains a secret`).toBe(false);
    }
    expect(outbound.filter((o) => o.headers.authorization).every((o) => new URL(o.url).origin === server.origin)).toBe(
      true,
    );
    expect(outbound.filter((o) => o.url.includes('/_presigned')).some((o) => o.headers.authorization)).toBe(false);
    expect(Object.keys(readTree(dir))).toStrictEqual(Object.keys(before));
  });

  it('refuses to follow a redirect, so the token never reaches another host', async () => {
    const elsewhere: string[] = [];
    const target = createServer((req, res) => {
      elsewhere.push(req.headers.authorization ?? 'no auth');
      res.end('{}');
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { location: `http://localhost:${targetPort}/_b/api/deploy` }).end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
    const dir = writeTree(tempDir('redir'), { 'index.html': 'x' });
    const { code, stderr } = await cli(['deploy', dir, '--slug', 'redir', '--base-url', origin], machine('laptop'));
    await Promise.all([new Promise((r) => target.close(r)), new Promise((r) => redirector.close(r))]);
    expect(code).toBe(1);
    expect(stderr).toBe(`boidem: could not reach ${origin}\n`);
    expect(elsewhere).toStrictEqual([]);
  });

  it('never prints the presigned URL when an upload fails', async () => {
    const failing: typeof fetch = async (input, init) =>
      String(input).includes('/_presigned') ? new Response('nope', { status: 403 }) : fetch(input, init);
    const dir = writeTree(tempDir('fail'), { 'index.html': `fail ${Math.random()}` });
    const { code, stdout, stderr, outbound } = await cli(
      ['deploy', dir, '--slug', 'failing', '--base-url', server.origin],
      machine('laptop'),
      { fetchImpl: failing },
    );
    expect(code).toBe(1);
    expect(stderr).toMatch(/^boidem: uploading a \d+-byte file failed with status 403\n$/);
    const presigned = outbound.find((o) => o.url.includes('/_presigned'))!.url;
    expect(stdout + stderr).not.toContain(new URL(presigned).search);
    expect(stdout + stderr).not.toContain('_presigned');
  });

  it('retries an upload once after a network error', async () => {
    let failures = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (String(input).includes('/_presigned') && failures++ === 0) throw new TypeError('fetch failed');
      return fetch(input, init);
    };
    const dir = writeTree(tempDir('flaky'), { 'index.html': `flaky ${Math.random()}` });
    const { code, outbound } = await cli(
      ['deploy', dir, '--slug', 'flaky', '--base-url', server.origin],
      machine('laptop'),
      { fetchImpl: flaky },
    );
    expect(code).toBe(0);
    expect(outbound.filter((o) => o.url.includes('/_presigned'))).toHaveLength(2);
  });
});

function bytes(files: Record<string, string>): number {
  return Object.values(files).reduce((n, s) => n + Buffer.byteLength(s), 0);
}
