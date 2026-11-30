import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deriveDeviceKey } from '../../src/auth/token.js';
import { cli, startServer, tempDir, writeTree } from './harness.js';

const mode = (path: string) => statSync(path).mode & 0o777;

describe('boidem device keygen', () => {
  const master = randomBytes(32);
  const masterB64 = master.toString('base64');
  const expectedKey = deriveDeviceKey(master, 'laptop');
  const secrets = [
    masterB64,
    master.toString('base64url'),
    expectedKey.toString('base64url'),
    expectedKey.toString('base64'),
    expectedKey.toString('hex'),
  ];

  it('reads UPLOAD_HMAC_KEY from stdin, writes device.json 0600 in a 0700 dir, and prints only the devices.json entry', async () => {
    const xdg = tempDir('cfg');
    const { code, stdout, stderr } = await cli(
      ['device', 'keygen', 'laptop', '--name', 'Work laptop'],
      { XDG_CONFIG_HOME: xdg },
      { stdin: `${masterB64}\n` },
    );
    expect(code).toBe(0);
    const entry = JSON.parse(stdout);
    expect(entry).toStrictEqual({ laptop: { name: 'Work laptop', createdAt: expect.any(String), revoked: false } });
    expect(Number.isNaN(Date.parse(entry.laptop.createdAt))).toBe(false);
    for (const secret of secrets) expect(stdout + stderr).not.toContain(secret);
    const path = join(xdg, 'boidem/device.json');
    expect(mode(path)).toBe(0o600);
    expect(mode(join(xdg, 'boidem'))).toBe(0o700);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toStrictEqual({
      deviceId: 'laptop',
      deviceKey: expectedKey.toString('base64url'),
    });
  });

  it('tightens an existing config dir to 0700', async () => {
    const xdg = tempDir('cfg');
    mkdirSync(join(xdg, 'boidem'), { mode: 0o755 });
    chmodSync(join(xdg, 'boidem'), 0o755);
    expect((await cli(['device', 'keygen', 'laptop'], { XDG_CONFIG_HOME: xdg }, { stdin: masterB64 })).code).toBe(0);
    expect(mode(join(xdg, 'boidem'))).toBe(0o700);
  });

  it('refuses to overwrite device.json without --force', async () => {
    const xdg = tempDir('cfg');
    const path = join(xdg, 'boidem/device.json');
    await cli(['device', 'keygen', 'laptop'], { XDG_CONFIG_HOME: xdg }, { stdin: masterB64 });
    const original = readFileSync(path, 'utf8');
    const other = randomBytes(32).toString('base64');
    const refused = await cli(['device', 'keygen', 'laptop'], { XDG_CONFIG_HOME: xdg }, { stdin: '' });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe(`boidem: ${path} already exists; pass --force to replace it\n`);
    expect(readFileSync(path, 'utf8')).toBe(original);
    const forced = await cli(['device', 'keygen', 'laptop', '--force'], { XDG_CONFIG_HOME: xdg }, { stdin: other });
    expect(forced.code).toBe(0);
    expect(readFileSync(path, 'utf8')).not.toBe(original);
    expect(mode(path)).toBe(0o600);
  });

  it('rejects a malformed master key and a bad device id without writing anything', async () => {
    const xdg = tempDir('cfg');
    const weak = await cli(['device', 'keygen', 'laptop'], { XDG_CONFIG_HOME: xdg }, { stdin: 'c2hvcnQ=' });
    expect(weak).toMatchObject({
      code: 1,
      stdout: '',
      stderr: 'boidem: UPLOAD_HMAC_KEY must be base64 of at least 32 bytes\n',
    });
    const badId = await cli(['device', 'keygen', 'Bad_Id'], { XDG_CONFIG_HOME: xdg }, { stdin: masterB64 });
    expect(badId.code).toBe(2);
    expect(existsSync(join(xdg, 'boidem/device.json'))).toBe(false);
  });
});

describe('device credentials for deploy', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(() => server.close());

  it('deploys with the device.json that keygen wrote', async () => {
    const xdg = tempDir('cfg');
    await cli(['device', 'keygen', 'laptop'], { XDG_CONFIG_HOME: xdg }, { stdin: server.masterKey.toString('base64') });
    const dir = writeTree(tempDir('site'), { 'index.html': 'from device.json' });
    const { code, stderr } = await cli(['deploy', dir, '--slug', 'keyed', '--base-url', server.origin], {
      XDG_CONFIG_HOME: xdg,
    });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(server.pointer('keyed')).not.toBeNull();
  });

  it.each([0o640, 0o604, 0o660])('refuses a device.json with mode %o and makes no network call', async (bits) => {
    const xdg = tempDir('cfg');
    await cli(['device', 'keygen', 'laptop'], { XDG_CONFIG_HOME: xdg }, { stdin: server.masterKey.toString('base64') });
    const path = join(xdg, 'boidem/device.json');
    chmodSync(path, bits);
    const fetchSpy = vi.fn<typeof fetch>();
    const dir = writeTree(tempDir('site'), { 'index.html': 'x' });
    const { code, stderr } = await cli(
      ['deploy', dir, '--slug', 'nope', '--base-url', server.origin],
      { XDG_CONFIG_HOME: xdg },
      { fetchImpl: fetchSpy },
    );
    expect(code).toBe(1);
    expect(stderr).toBe(`boidem: ${path} is accessible to other users; run: chmod 600 ${path}\n`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not echo a malformed device.json, which may hold the key', async () => {
    const xdg = tempDir('cfg');
    const path = join(
      writeTree(xdg, { 'boidem/device.json': '{"deviceId":"laptop","deviceKey":"SECRETVALUE' }),
      'boidem/device.json',
    );
    chmodSync(path, 0o600);
    const dir = writeTree(tempDir('site'), { 'index.html': 'x' });
    const { code, stderr } = await cli(['deploy', dir, '--slug', 'nope', '--base-url', server.origin], {
      XDG_CONFIG_HOME: xdg,
    });
    expect(code).toBe(1);
    expect(stderr).toBe(`boidem: ${path} is not valid JSON\n`);
  });

  it('does not echo env values when the id and key are swapped', async () => {
    const dir = writeTree(tempDir('site'), { 'index.html': 'x' });
    const key = randomBytes(32).toString('base64url');
    const { code, stderr } = await cli(['deploy', dir, '--slug', 's'], {
      XDG_CONFIG_HOME: tempDir('cfg'),
      BOIDEM_DEVICE_ID: key,
      BOIDEM_DEVICE_KEY: 'laptop',
    });
    expect(code).toBe(1);
    expect(stderr).toBe('boidem: the device id in the environment is invalid (a-z, 0-9 and -, up to 32)\n');
  });

  it('needs both env vars or neither', async () => {
    const dir = writeTree(tempDir('site'), { 'index.html': 'x' });
    const { code, stderr } = await cli(['deploy', dir, '--base-url', server.origin], {
      XDG_CONFIG_HOME: tempDir('cfg'),
      BOIDEM_DEVICE_ID: 'laptop',
    });
    expect(code).toBe(1);
    expect(stderr).toBe('boidem: set both BOIDEM_DEVICE_ID and BOIDEM_DEVICE_KEY, or neither\n');
  });

  it('a wrong device key gets the 401 from the server', async () => {
    const dir = writeTree(tempDir('site'), { 'index.html': 'x' });
    const env = {
      XDG_CONFIG_HOME: tempDir('cfg'),
      BOIDEM_DEVICE_ID: 'laptop',
      BOIDEM_DEVICE_KEY: randomBytes(32).toString('base64url'),
    };
    const { code, stderr } = await cli(['deploy', dir, '--slug', 'nope', '--base-url', server.origin], env);
    expect(code).toBe(1);
    expect(stderr).toBe('boidem: deploy failed: 401 unauthorized\n');
  });
});

describe('base URL', () => {
  const env = (extra: Record<string, string> = {}) => ({
    XDG_CONFIG_HOME: tempDir('cfg'),
    BOIDEM_DEVICE_ID: 'laptop',
    BOIDEM_DEVICE_KEY: randomBytes(32).toString('base64url'),
    ...extra,
  });
  const site = () => writeTree(tempDir('site'), { 'index.html': 'x' });
  const answer401 = vi.fn<typeof fetch>(async () => Response.json({ error: 'unauthorized' }, { status: 401 }));
  const firstUrl = () => String(answer401.mock.calls.at(-1)![0]);

  it('defaults to https://boidem.snirsh.codes', async () => {
    await cli(['deploy', site(), '--slug', 's'], env(), { fetchImpl: answer401 });
    expect(firstUrl()).toBe('https://boidem.snirsh.codes/_b/api/deploy');
  });

  it('accepts http://localhost', async () => {
    await cli(['deploy', site(), '--slug', 's', '--base-url', 'http://localhost:8787'], env(), {
      fetchImpl: answer401,
    });
    expect(firstUrl()).toBe('http://localhost:8787/_b/api/deploy');
  });

  it('takes BOIDEM_URL, and --base-url over it', async () => {
    await cli(['deploy', site(), '--slug', 's'], env({ BOIDEM_URL: 'https://env.example' }), { fetchImpl: answer401 });
    expect(firstUrl()).toBe('https://env.example/_b/api/deploy');
    await cli(
      ['deploy', site(), '--slug', 's', '--base-url', 'https://flag.example/'],
      env({ BOIDEM_URL: 'https://env.example' }),
      { fetchImpl: answer401 },
    );
    expect(firstUrl()).toBe('https://flag.example/_b/api/deploy');
  });

  it.each([
    ['--base-url', 'http://example.com'],
    ['--base-url', 'http://10.0.0.1:3000'],
    ['--base-url', 'ftp://localhost'],
    ['env', 'http://boidem.snirsh.codes'],
  ])('refuses %s %s before any network call', async (where, url) => {
    const fetchSpy = vi.fn<typeof fetch>();
    const args = ['deploy', site(), '--slug', 's', ...(where === 'env' ? [] : ['--base-url', url])];
    const { code, stderr } = await cli(args, env(where === 'env' ? { BOIDEM_URL: url } : {}), { fetchImpl: fetchSpy });
    expect(code).toBe(1);
    expect(stderr).toBe('boidem: base URL must be https (http only for localhost or 127.0.0.1)\n');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an http presigned URL that is not loopback', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith('/_b/api/deploy')
        ? Response.json({
            deployId: 'x',
            ticket: 't',
            upload: [
              { sha256: createHash('sha256').update('x').digest('hex'), url: 'http://evil.example/put', headers: {} },
            ],
          })
        : new Response(null, { status: 500 }),
    );
    const dir = writeTree(tempDir('site'), { 'index.html': 'x' });
    const { code, stderr } = await cli(['deploy', dir, '--slug', 's', '--base-url', 'https://ok.example'], env(), {
      fetchImpl: fetchSpy,
    });
    expect(code).toBe(1);
    expect(stderr).toBe('boidem: the server returned an upload URL that is not https\n');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
