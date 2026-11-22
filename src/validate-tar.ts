import { createHash, type Hash } from 'node:crypto';
import { promises as stream, type Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

export type RejectionCode =
  | 'bad-digest-claim' | 'digest-mismatch'
  | 'not-gzip' | 'gzip-corrupt' | 'trailing-data' | 'truncated'
  | 'compressed-too-large' | 'uncompressed-too-large'
  | 'bad-header' | 'bad-header-checksum' | 'unsupported-entry-type'
  | 'bad-path' | 'duplicate-path' | 'path-collision' | 'missing-index-html';
export type ValidatedFile = { path: string; size: number; sha256: string; contentType: string };
export type ValidationResult =
  | { ok: true; files: ValidatedFile[] }
  | { ok: false; reason: RejectionCode; detail: string; entry?: string };

export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

type Failure = Extract<ValidationResult, { ok: false }>;
type Kind = 'file' | 'dir';
type Entry = { path: string; size: number };
type State =
  | { kind: 'header'; buf: Uint8Array; filled: number }
  | { kind: 'data'; entry: Entry; remaining: number; hash: Hash }
  | { kind: 'padding'; remaining: number }
  | { kind: 'eof'; zeroBytes: number };

const BLOCK = 512;
const EOF_MARKER = 2 * BLOCK;
const GZIP_MAGIC = [0x1f, 0x8b];
const ENTRY_KINDS = new Map<number, Kind>([[0x30, 'file'], [0x00, 'file'], [0x35, 'dir']]);
const CONTENT_TYPES = new Map([
  ['html', 'text/html; charset=utf-8'], ['htm', 'text/html; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'], ['mjs', 'text/javascript; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'], ['map', 'application/json; charset=utf-8'],
  ['svg', 'image/svg+xml; charset=utf-8'], ['xml', 'application/xml; charset=utf-8'],
  ['txt', 'text/plain; charset=utf-8'], ['md', 'text/markdown; charset=utf-8'],
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['avif', 'image/avif'], ['ico', 'image/x-icon'],
  ['wasm', 'application/wasm'], ['woff', 'font/woff'], ['woff2', 'font/woff2'], ['pdf', 'application/pdf'],
]);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class Rejection extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.detail);
    this.failure = failure;
  }
}

function reject(reason: RejectionCode, detail: string, entry?: string): never {
  throw new Rejection(entry === undefined ? { ok: false, reason, detail } : { ok: false, reason, detail, entry });
}

export async function validateTarGz(
  input: Readable | AsyncIterable<Uint8Array> | Uint8Array,
  claimedSha256: string,
  opts: { maxCompressedBytes?: number; maxUncompressedBytes?: number } = {},
): Promise<ValidationResult> {
  const maxCompressed = limit(opts.maxCompressedBytes, 'maxCompressedBytes');
  const maxUncompressed = limit(opts.maxUncompressedBytes, 'maxUncompressedBytes');
  const chunks = sourceOf(input);
  let received = 0;
  const digest = createHash('sha256');
  async function* compressed() {
    for await (const chunk of chunks) {
      if (!(chunk instanceof Uint8Array)) throw new TypeError('input chunks must be Uint8Array');
      for (let i = 0; i < chunk.length && received + i < GZIP_MAGIC.length; i++) {
        if (chunk[i] !== GZIP_MAGIC[received + i]) reject('not-gzip', 'input does not start with the gzip magic bytes');
      }
      received += chunk.length;
      if (received > maxCompressed) reject('compressed-too-large', `compressed input exceeds ${maxCompressed} bytes`);
      digest.update(chunk);
      yield chunk;
    }
    if (received < GZIP_MAGIC.length) reject('not-gzip', 'input is too short to be gzip');
  }

  try {
    if (typeof claimedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(claimedSha256)) {
      reject('bad-digest-claim', 'claimed digest is not 64 hex characters');
    }
    const gunzip = createGunzip();
    const tar = tarReader(maxUncompressed);
    try {
      await stream.pipeline(compressed(), gunzip, async (decompressed: AsyncIterable<Uint8Array>) => {
        for await (const chunk of decompressed) tar.feed(chunk);
      });
    } catch (err) {
      // Gunzip ends its output when it refuses bytes after the member, and pipeline then tears the source down.
      if (err instanceof Rejection || !gunzip.readableEnded || gunzip.writableFinished) throw err;
    }
    const files = tar.finish();
    if (gunzip.bytesWritten < received) reject('trailing-data', 'bytes follow the end of the gzip stream');
    if (!files.some((file) => file.path === 'index.html')) {
      reject('missing-index-html', 'no index.html at the archive root');
    }
    if (digest.digest('hex') !== claimedSha256.toLowerCase()) {
      reject('digest-mismatch', 'archive sha256 does not match the claim');
    }
    return { ok: true, files };
  } catch (err) {
    if (err instanceof Rejection) return err.failure;
    const failure = gzipFailure(err);
    if (failure) return failure;
    throw err;
  }
}

function limit(value: number | undefined, name: string): number {
  if (value === undefined) return DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function sourceOf(input: unknown): Iterable<unknown> | AsyncIterable<unknown> {
  if (input instanceof Uint8Array) return [input];
  if (input != null && typeof (input as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
    return input as AsyncIterable<unknown>;
  }
  throw new TypeError('input must be a Readable, an AsyncIterable<Uint8Array>, or a Uint8Array');
}

function gzipFailure(err: unknown): Failure | undefined {
  if (!(err instanceof Error) || !('code' in err) || typeof err.code !== 'string' || !err.code.startsWith('Z_')) {
    return undefined;
  }
  if (err.code === 'Z_BUF_ERROR') return { ok: false, reason: 'truncated', detail: 'gzip stream ends early' };
  // The first member's magic was already checked, so this means gunzip read the bytes after it as a new member.
  if (err.message === 'incorrect header check') {
    return { ok: false, reason: 'trailing-data', detail: 'non-gzip bytes follow the gzip stream' };
  }
  return { ok: false, reason: 'gzip-corrupt', detail: err.message };
}

function tarReader(max: number) {
  let state: State = nextHeader();
  let total = 0;
  let declared = 0;
  const files: ValidatedFile[] = [];
  const seen = new Map<string, { spelling: string; kind: Kind; explicit: boolean }>();

  function feed(chunk: Uint8Array): void {
    const room = max - total;
    total += chunk.length;
    if (chunk.length <= room) return consume(chunk);
    consume(chunk.subarray(0, room));
    reject('uncompressed-too-large', `decompressed archive exceeds ${max} bytes`);
  }

  function consume(chunk: Uint8Array): void {
    let i = 0;
    while (i < chunk.length) {
      const s = state;
      switch (s.kind) {
        case 'header': {
          const n = Math.min(BLOCK - s.filled, chunk.length - i);
          s.buf.set(chunk.subarray(i, i + n), s.filled);
          s.filled += n;
          i += n;
          if (s.filled === BLOCK) state = parseHeader(s.buf);
          break;
        }
        case 'data': {
          const n = Math.min(s.remaining, chunk.length - i);
          s.hash.update(chunk.subarray(i, i + n));
          s.remaining -= n;
          i += n;
          if (s.remaining === 0) state = endFile(s);
          break;
        }
        case 'padding': {
          const n = Math.min(s.remaining, chunk.length - i);
          s.remaining -= n;
          i += n;
          if (s.remaining === 0) state = nextHeader();
          break;
        }
        case 'eof': {
          for (; i < chunk.length; i++, s.zeroBytes++) {
            if (chunk[i] === 0) continue;
            if (s.zeroBytes < EOF_MARKER) reject('bad-header', 'a zero block is followed by a non-zero block');
            reject('trailing-data', 'non-zero bytes follow the tar end-of-archive marker');
          }
        }
      }
    }
  }

  function parseHeader(block: Uint8Array): State {
    if (block.every((b) => b === 0)) return { kind: 'eof', zeroBytes: BLOCK };
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
    if (octal(block.subarray(148, 156)) !== sum) reject('bad-header-checksum', 'tar header checksum does not match');
    const magic = String.fromCharCode(...block.subarray(257, 265));
    const posix = magic === 'ustar\u000000';
    if (!posix && magic !== 'ustar  \u0000') reject('bad-header', 'tar header is neither POSIX ustar nor GNU');
    const name = pathField(block.subarray(0, 100));
    const prefix = posix ? pathField(block.subarray(345, 500)) : '';
    if (name === undefined || prefix === undefined) reject('bad-path', 'path field is not NUL-terminated UTF-8');
    const raw = prefix ? `${prefix}/${name}` : name;
    const type = block[156]!;
    const kind = ENTRY_KINDS.get(type);
    if (!kind) reject('unsupported-entry-type', `entry type ${JSON.stringify(String.fromCharCode(type))}`, raw);
    const size = octal(block.subarray(124, 136));
    if (size === undefined) reject('bad-header', 'size is not a terminated octal number', raw);
    if (kind === 'dir' && size !== 0) reject('bad-header', 'directory entry has a non-zero size', raw);
    declared += size;
    if (declared > max) reject('uncompressed-too-large', `declared entry sizes exceed ${max} bytes`, raw);
    const path = normalize(raw, kind);
    if (path === undefined) return nextHeader();
    claim(path, kind);
    if (kind === 'dir') return nextHeader();
    const data: State = { kind: 'data', entry: { path, size }, remaining: size, hash: createHash('sha256') };
    return size === 0 ? endFile(data) : data;
  }

  function endFile(s: Extract<State, { kind: 'data' }>): State {
    const { path, size } = s.entry;
    files.push({ path, size, sha256: s.hash.digest('hex'), contentType: contentType(path) });
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    return padding === 0 ? nextHeader() : { kind: 'padding', remaining: padding };
  }

  function claim(path: string, kind: Kind): void {
    const segments = path.split('/');
    for (let i = 1; i <= segments.length; i++) {
      const explicit = i === segments.length;
      const spelling = segments.slice(0, i).join('/');
      const wanted = explicit ? kind : 'dir';
      const key = spelling.toLowerCase();
      const prior = seen.get(key);
      if (!prior) {
        seen.set(key, { spelling, kind: wanted, explicit });
        continue;
      }
      if (prior.spelling !== spelling || prior.kind !== wanted) {
        reject('path-collision', `${JSON.stringify(path)} collides with ${JSON.stringify(prior.spelling)}`, path);
      }
      if (explicit && prior.explicit) reject('duplicate-path', `${JSON.stringify(path)} appears twice`, path);
      prior.explicit ||= explicit;
    }
  }

  function finish(): ValidatedFile[] {
    if (state.kind !== 'eof' || state.zeroBytes < EOF_MARKER) {
      reject('truncated', 'archive ends before the tar end-of-archive marker');
    }
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  return { feed, finish };
}

function nextHeader(): State {
  return { kind: 'header', buf: new Uint8Array(BLOCK), filled: 0 };
}

function octal(field: Uint8Array): number | undefined {
  const digits = /^ *([0-7]+)[ \0]+$/.exec(String.fromCharCode(...field))?.[1];
  return digits === undefined ? undefined : parseInt(digits, 8);
}

function pathField(field: Uint8Array): string | undefined {
  const nul = field.indexOf(0);
  const end = nul === -1 ? field.length : nul;
  if (field.subarray(end).some((b) => b !== 0)) return undefined;
  try {
    return utf8.decode(field.subarray(0, end));
  } catch {
    return undefined;
  }
}

function normalize(raw: string, kind: Kind): string | undefined {
  let path = raw.startsWith('./') ? raw.slice(2) : raw;
  if (kind === 'dir') {
    if (path === '' || path === '.') return undefined;
    if (path.endsWith('/')) path = path.slice(0, -1);
  }
  if (/[\\\x00-\x1f\x7f]/.test(path) || path.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    reject('bad-path', `unsafe path ${JSON.stringify(raw)}`, raw);
  }
  return path;
}

function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return CONTENT_TYPES.get(dot === -1 ? '' : name.slice(dot + 1).toLowerCase()) ?? 'application/octet-stream';
}
