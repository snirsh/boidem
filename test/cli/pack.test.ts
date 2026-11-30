import { cpSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { chooseSlug, pack, resolveInput } from '../../src/cli/pack.js';
import { cli, readTree, tempDir, writeTree } from './harness.js';

type TarEntry = { path: string; type: string; mode: string; uid: string; gid: string; mtime: string; size: number };

function list(tarGz: Buffer): TarEntry[] {
  const tar = gunzipSync(tarGz);
  const field = (block: Buffer, start: number, end: number) =>
    block.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
  const out: TarEntry[] = [];
  for (let at = 0; at < tar.length;) {
    const block = tar.subarray(at, at + 512);
    if (block.every((b) => b === 0)) break;
    const size = parseInt(field(block, 124, 136), 8);
    const prefix = field(block, 345, 500);
    const name = field(block, 0, 100);
    out.push({
      path: prefix ? `${prefix}/${name}` : name,
      type: field(block, 156, 157),
      mode: field(block, 100, 108),
      uid: field(block, 108, 116),
      gid: field(block, 116, 124),
      mtime: field(block, 136, 148),
      size,
    });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const SITE = {
  'index.html': '<!doctype html><title>t</title>',
  'a-c.txt': 'dash',
  'a/b.txt': 'slash',
  'B.txt': 'upper',
  [`${'d'.repeat(60)}/${'e'.repeat(60)}.css`]: 'long path',
};

describe('pack', () => {
  it('produces identical tar bytes and tarSha256 across runs and copies with different mtimes', async () => {
    const first = writeTree(tempDir('site'), SITE);
    const copy = tempDir('copy');
    cpSync(first, copy, { recursive: true });
    utimesSync(join(copy, 'index.html'), 1_000_000, 1_000_000);
    const [a, b, c] = await Promise.all([
      pack(await resolveInput(first)),
      pack(await resolveInput(first)),
      pack(await resolveInput(copy)),
    ]);
    expect(b.tarGz.equals(a.tarGz)).toBe(true);
    expect(c.tarGz.equals(a.tarGz)).toBe(true);
    expect(c.tarSha256).toBe(a.tarSha256);
    expect(c.manifest.deployId).toBe(a.manifest.deployId);
  });

  it('writes entries in byte order of the full path, with fixed ustar fields', async () => {
    const packed = await pack(await resolveInput(writeTree(tempDir('site'), SITE)));
    const entries = list(packed.tarGz);
    expect(entries.map((e) => e.path)).toStrictEqual([
      'B.txt',
      'a-c.txt',
      'a/b.txt',
      `${'d'.repeat(60)}/${'e'.repeat(60)}.css`,
      'index.html',
    ]);
    for (const e of entries)
      expect([e.type, e.mode, e.uid, e.gid, e.mtime]).toStrictEqual([
        '0',
        '0000644',
        '0000000',
        '0000000',
        '00000000000',
      ]);
  });

  it('builds the manifest the API expects: file entries with sha256 and size', async () => {
    const packed = await pack(await resolveInput(writeTree(tempDir('site'), { 'index.html': 'hi', 'x.css': 'hi' })));
    expect(packed.kind).toBe('site');
    expect(packed.files).toStrictEqual([
      {
        path: 'index.html',
        type: 'file',
        size: 2,
        sha256: '8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4',
      },
      {
        path: 'x.css',
        type: 'file',
        size: 2,
        sha256: '8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4',
      },
    ]);
    expect(packed.manifest.blobs).toHaveLength(1);
  });

  it('packs a directory name longer than 100 bytes and non-ASCII names', async () => {
    const long = `${'n'.repeat(120)}/é-ü.css`;
    const packed = await pack(await resolveInput(writeTree(tempDir('site'), { 'index.html': 'hi', [long]: 'x' })));
    expect(list(packed.tarGz).map((e) => e.path)).toStrictEqual(['index.html', long]);
  });

  it('accepts a site just under the size limit, which the tar overhead pushes over it', async () => {
    const dir = writeTree(tempDir('big'), { 'index.html': 'hi' });
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(100 * 1024 * 1024 - 1000));
    const packed = await pack(await resolveInput(dir));
    expect(packed.files.map((f) => f.size)).toStrictEqual([100 * 1024 * 1024 - 1000, 2]);
    writeFileSync(join(dir, 'more.bin'), Buffer.alloc(1001));
    await expect(pack(await resolveInput(dir))).rejects.toThrow('the site is larger than 104857600 bytes');
  });

  it('skips .git and .DS_Store at any depth', async () => {
    const dir = writeTree(tempDir('site'), {
      'index.html': 'hi',
      '.git/config': 'secret-ish',
      '.DS_Store': 'junk',
      'sub/.DS_Store': 'junk',
      'sub/.git': 'gitdir: ../x',
      'sub/ok.txt': 'ok',
    });
    const packed = await pack(await resolveInput(dir));
    expect(list(packed.tarGz).map((e) => e.path)).toStrictEqual(['index.html', 'sub/ok.txt']);
  });

  it('rejects a symlink inside the site, and a symlinked site root', async () => {
    const dir = writeTree(tempDir('site'), { 'index.html': 'hi' });
    symlinkSync('/etc/hosts', join(dir, 'hosts'));
    await expect(pack(await resolveInput(dir))).rejects.toThrow(
      'hosts is a symlink; only regular files and directories can be deployed',
    );
    const link = join(tempDir('link'), 'site');
    symlinkSync(writeTree(tempDir('real'), { 'index.html': 'hi' }), link);
    await expect(resolveInput(link)).rejects.toThrow('is a symlink');
  });

  it('rejects a directory without a root index.html', async () => {
    const dir = writeTree(tempDir('site'), { 'sub/index.html': 'hi' });
    await expect(pack(await resolveInput(dir))).rejects.toThrow('no index.html at the root');
  });

  it('turns a single lowercase .html file into index.html byte for byte', async () => {
    const dir = tempDir('one');
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x3c, 0x70, 0x3e, 0x0d, 0x0a, 0x00, 0xff]);
    writeFileSync(join(dir, 'Report.html'), bytes);
    const input = await resolveInput(join(dir, 'Report.html'));
    const packed = await pack(input);
    expect(input).toMatchObject({ kind: 'html', name: 'Report' });
    expect(packed.kind).toBe('html');
    expect(packed.files.map((f) => f.path)).toStrictEqual(['index.html']);
    expect(packed.blobs.get(packed.files[0]!.sha256)).toStrictEqual(bytes);
  });

  it('refuses .HTML and other single files', async () => {
    const dir = writeTree(tempDir('one'), { 'page.HTML': 'x', 'notes.txt': 'x' });
    await expect(resolveInput(join(dir, 'page.HTML'))).rejects.toThrow('is not a directory or a .html file');
    await expect(resolveInput(join(dir, 'notes.txt'))).rejects.toThrow('is not a directory or a .html file');
  });

  it('never writes into the site directory', async () => {
    const dir = writeTree(tempDir('site'), SITE);
    const before = readTree(dir);
    await pack(await resolveInput(dir));
    expect(readTree(dir)).toStrictEqual(before);
  });
});

describe('deploy input errors stop before any network call', () => {
  const env = {
    XDG_CONFIG_HOME: tempDir('cfg'),
    BOIDEM_DEVICE_ID: 'laptop',
    BOIDEM_DEVICE_KEY: Buffer.alloc(32, 7).toString('base64url'),
  };

  it('says markdown is not yet supported', async () => {
    const dir = writeTree(tempDir('md'), { 'README.md': '# hi' });
    const { code, stderr, outbound } = await cli(['deploy', join(dir, 'README.md')], env);
    expect(code).not.toBe(0);
    expect(stderr).toBe('boidem: not yet: markdown deploys come in a later slice\n');
    expect(outbound).toStrictEqual([]);
  });

  it('refuses a manifest over the server body limit before any request', async () => {
    const files = Object.fromEntries(Array.from({ length: 9000 }, (_, i) => [`assets/file-${i}.txt`, String(i)]));
    const dir = writeTree(tempDir('many'), { 'index.html': 'hi', ...files });
    const fetchSpy = vi.fn<typeof fetch>();
    const { code, stderr } = await cli(['deploy', dir, '--slug', 'many'], env, { fetchImpl: fetchSpy });
    expect(code).toBe(1);
    expect(stderr).toMatch(
      /^boidem: the manifest is \d+ bytes, over the server's 1048576-byte request limit; deploy fewer files\n$/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a missing index.html locally', async () => {
    const dir = writeTree(tempDir('noindex'), { 'about.html': 'x' });
    const fetchSpy = vi.fn<typeof fetch>();
    const { code, stderr } = await cli(['deploy', dir], env, { fetchImpl: fetchSpy });
    expect(code).toBe(1);
    expect(stderr).toBe('boidem: no index.html at the root\n');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('slug', () => {
  it('derives from the base name and validates with the site rule', () => {
    expect(chooseSlug(undefined, 'My Site_v2.0')).toBe('my-site-v2-0');
    expect(chooseSlug(undefined, '--Hello--')).toBe('hello');
    expect(chooseSlug(undefined, 'x'.repeat(70))).toBe('x'.repeat(63));
    expect(chooseSlug(undefined, `${'x'.repeat(62)}_y`)).toBe('x'.repeat(62));
    expect(() => chooseSlug(undefined, 'api')).toThrow('pass --slug');
    expect(() => chooseSlug(undefined, '日本')).toThrow('pass --slug');
  });

  it('checks --slug against the same rule and reserved list', () => {
    expect(chooseSlug('ok-1', 'ignored')).toBe('ok-1');
    for (const bad of ['_b', 'admin', 'Upper', '-lead', 'x'.repeat(64), ''])
      expect(() => chooseSlug(bad, 'x')).toThrow('invalid slug');
  });

  it('prints the chosen slug', async () => {
    const dir = writeTree(tempDir('Fancy Name'), { 'nope.txt': 'x' });
    const { stdout } = await cli(['deploy', dir], { XDG_CONFIG_HOME: tempDir('cfg') });
    expect(stdout).toMatch(/^slug: boidem-fancy-name-[a-z0-9]+\n$/);
  });
});
