import { createHash } from 'node:crypto';
import { constants, promises as fs, type Stats } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type DeployKind, type DeployManifest, validateManifest } from '../manifest.js';
import { MAX_SITE_BYTES, Rejection } from '../rules.js';
import { isSiteSlug } from '../serve/site.js';
import { validateTarGz } from '../validate-tar.js';
import { CliError } from './io.js';

export type Input = { kind: 'site'; dir: string; name: string } | { kind: 'html'; file: string; name: string };
export type ManifestEntry = { path: string; type: 'file'; size: number; sha256: string };
export type Packed = {
  kind: DeployKind;
  tarGz: Buffer;
  tarSha256: string;
  files: ManifestEntry[];
  manifest: DeployManifest;
  blobs: Map<string, Buffer<ArrayBuffer>>;
};
type FileEntry = { path: string; bytes: Buffer<ArrayBuffer> };

const BLOCK = 512;
// Header plus worst-case padding per file, the end marker, and slack for gzip's framing of incompressible data.
const TAR_BYTES_PER_FILE = 2 * BLOCK;
const TAR_FIXED_BYTES = 2 * BLOCK + 64 * 1024;
const SKIPPED = new Set(['.git', '.DS_Store']);
const MAX_SLUG = 63;

export async function resolveInput(arg: string): Promise<Input> {
  if (/\.(md|markdown)$/i.test(arg)) throw new CliError('not yet: markdown deploys come in a later slice');
  const stats = await lstatOrNull(arg);
  if (!stats) throw new CliError(`${arg} does not exist`);
  if (stats.isSymbolicLink()) throw new CliError(`${arg} is a symlink; pass the real directory or file`);
  if (stats.isDirectory()) return { kind: 'site', dir: arg, name: basename(resolve(arg)) };
  if (stats.isFile() && arg.endsWith('.html')) return { kind: 'html', file: arg, name: basename(arg, '.html') };
  throw new CliError(`${arg} is not a directory or a .html file`);
}

export function chooseSlug(flag: string | undefined, name: string): string {
  if (flag !== undefined) {
    if (!isSiteSlug(flag)) {
      throw new CliError(
        `invalid slug ${JSON.stringify(flag)}: use up to 63 of a-z, 0-9 and -, starting with a letter or digit`,
      );
    }
    return flag;
  }
  const derived = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
  if (!isSiteSlug(derived))
    throw new CliError(`cannot derive a usable slug from ${JSON.stringify(name)}; pass --slug <slug>`);
  return derived;
}

export async function pack(input: Input): Promise<Packed> {
  const entries: FileEntry[] =
    input.kind === 'html'
      ? [{ path: 'index.html', bytes: await readRegular(input.file, 'index.html') }]
      : await walk(input.dir);
  const tarGz = gzipSync(tar(entries), { level: 9 });
  // The gzip OS byte varies by platform; fixing it keeps tarSha256 the same on macOS and Linux.
  tarGz[9] = 0xff;
  const tarSha256 = createHash('sha256').update(tarGz).digest('hex');
  const tarLimit = MAX_SITE_BYTES + TAR_BYTES_PER_FILE * entries.length + TAR_FIXED_BYTES;
  const checked = await validateTarGz(tarGz, tarSha256, {
    maxCompressedBytes: tarLimit,
    maxUncompressedBytes: tarLimit,
  });
  if (!checked.ok)
    throw new CliError(checked.entry === undefined ? checked.detail : `${checked.entry}: ${checked.detail}`);
  const files = checked.files.map(({ path, size, sha256 }): ManifestEntry => ({ path, type: 'file', size, sha256 }));
  let manifest: DeployManifest;
  try {
    manifest = validateManifest(input.kind, files);
  } catch (err) {
    if (err instanceof Rejection)
      throw new CliError(err.entry === undefined ? err.message : `${err.entry}: ${err.message}`);
    throw err;
  }
  const bytesByPath = new Map(entries.map((e) => [e.path, e.bytes]));
  const blobs = new Map(checked.files.map((f) => [f.sha256, bytesByPath.get(f.path)!]));
  return { kind: input.kind, tarGz, tarSha256, files, manifest, blobs };
}

const byUtf8Bytes = (a: FileEntry, b: FileEntry): number => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

async function walk(root: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  let total = 0;
  async function visit(dir: string, prefix: string): Promise<void> {
    for (const name of await fs.readdir(dir)) {
      if (SKIPPED.has(name)) continue;
      const abs = join(dir, name);
      const path = `${prefix}${name}`;
      const stats = await fs.lstat(abs);
      if (stats.isDirectory()) {
        await visit(abs, `${path}/`);
      } else if (stats.isFile()) {
        total += stats.size;
        if (total > MAX_SITE_BYTES) throw new CliError(`the site is larger than ${MAX_SITE_BYTES} bytes`);
        entries.push({ path, bytes: await readRegular(abs, path) });
      } else {
        throw new CliError(`${path} is ${describe(stats)}; only regular files and directories can be deployed`);
      }
    }
  }
  await visit(root, '');
  return entries.sort(byUtf8Bytes);
}

// O_NOFOLLOW plus fstat closes the gap between lstat and open where a file could become a symlink.
async function readRegular(abs: string, path: string): Promise<Buffer<ArrayBuffer>> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP')
      throw new CliError(`${path} is a symlink; only regular files and directories can be deployed`);
    throw err;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile())
      throw new CliError(`${path} is ${describe(stats)}; only regular files and directories can be deployed`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function describe(stats: Stats): string {
  if (stats.isSymbolicLink()) return 'a symlink';
  if (stats.isDirectory()) return 'a directory';
  if (stats.isFIFO()) return 'a FIFO';
  if (stats.isSocket()) return 'a socket';
  if (stats.isBlockDevice() || stats.isCharacterDevice()) return 'a device file';
  return 'not a regular file';
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await fs.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function tar(entries: FileEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const { path, bytes } of entries) {
    parts.push(header(path, bytes.length), bytes, Buffer.alloc((BLOCK - (bytes.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(parts);
}

function header(path: string, size: number): Buffer {
  const block = Buffer.alloc(BLOCK);
  const [prefix, name] = splitPath(path);
  block.write(name, 0, 'utf8');
  const octal = (offset: number, width: number, value: number) =>
    block.write(`${value.toString(8).padStart(width - 1, '0')}\0`, offset, 'latin1');
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  block.fill(0x20, 148, 156);
  block.write('0', 156, 'latin1');
  block.write('ustar\u000000', 257, 'latin1');
  block.write(prefix, 345, 'utf8');
  const sum = block.reduce((acc, byte) => acc + byte, 0);
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

function splitPath(path: string): [prefix: string, name: string] {
  if (Buffer.byteLength(path) <= 100) return ['', path];
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) > 155) break;
    if (Buffer.byteLength(name) <= 100) return [prefix, name];
  }
  throw new CliError(`${path} is too long to pack (ustar allows 100 bytes per name, 255 in total)`);
}
