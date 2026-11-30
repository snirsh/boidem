import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_BYTES, type RejectionCode, validateTarGz } from '../src/validate-tar.js';
import {
  bytes,
  chunked,
  concat,
  entry,
  type EntrySpec,
  gnuLongName,
  gunzippedLength,
  gzip,
  gzipZeros,
  pax,
  sha256,
  tar,
} from './tar-fixtures.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const indexHtml = '<!doctype html><title>boidem</title><script src="assets/app.js"></script>';
const appJs = "console.log('hi');\n".padEnd(512, ' ');
const logoPng = Uint8Array.from({ length: 1300 }, (_, i) => (i * 31 + 7) % 256);

const INDEX: EntrySpec = { name: 'index.html', body: indexHtml };
const site = (...entries: EntrySpec[]) => gzip(tar([INDEX, ...entries]));
const validate = (gz: Uint8Array, opts?: Parameters<typeof validateTarGz>[2]) => validateTarGz(gz, sha256(gz), opts);
const rejected = (reason: RejectionCode, entry?: string) => ({
  ok: false,
  reason,
  detail: expect.any(String),
  ...(entry === undefined ? {} : { entry }),
});

const happy = gzip(
  tar([
    { name: './', type: '5' },
    { name: './index.html', body: indexHtml },
    { name: 'assets/', type: '5' },
    { name: 'assets/app.js', body: appJs },
    { name: 'assets/img/logo.png', body: logoPng, format: 'gnu' },
    { name: 'assets/.keep', body: '' },
  ]),
);
const happyFiles = [
  { path: 'assets/.keep', size: 0, sha256: sha256(''), contentType: 'application/octet-stream' },
  { path: 'assets/app.js', size: 512, sha256: sha256(appJs), contentType: 'text/javascript; charset=utf-8' },
  { path: 'assets/img/logo.png', size: 1300, sha256: sha256(logoPng), contentType: 'image/png' },
  { path: 'index.html', size: indexHtml.length, sha256: sha256(indexHtml), contentType: 'text/html; charset=utf-8' },
];

describe('accepted archives', () => {
  it('lists every file with size, sha256 and content type, sorted by path', async () => {
    expect(await validate(happy)).toStrictEqual({ ok: true, files: happyFiles });
  });

  it.each([1, 7])('gives the same result for a Readable in %i-byte chunks', async (size) => {
    expect(await validateTarGz(chunked(happy, size), sha256(happy))).toStrictEqual({ ok: true, files: happyFiles });
  });

  it('accepts an uppercase hex digest claim', async () => {
    expect(await validateTarGz(happy, sha256(happy).toUpperCase())).toStrictEqual({ ok: true, files: happyFiles });
  });

  it('joins the ustar prefix field with the name', async () => {
    const result = await validate(site({ name: 'x.css', prefix: 'assets', body: 'a{}' }));
    expect(result).toStrictEqual({
      ok: true,
      files: [
        { path: 'assets/x.css', size: 3, sha256: sha256('a{}'), contentType: 'text/css; charset=utf-8' },
        {
          path: 'index.html',
          size: indexHtml.length,
          sha256: sha256(indexHtml),
          contentType: 'text/html; charset=utf-8',
        },
      ],
    });
  });

  it('ignores the prefix area of a GNU header', async () => {
    const gz = gzip(tar([{ ...INDEX, format: 'gnu', patch: [[345, 'atime-and-ctime-live-here']] }]));
    expect(await validate(gz)).toStrictEqual({ ok: true, files: [happyFiles[3]] });
  });

  it('accepts a second gzip member that only inflates to zeros', async () => {
    const gz = concat(site(), gzip(new Uint8Array(10 * 512)));
    expect(await validate(gz)).toMatchObject({ ok: true });
  });
});

describe('rejected archives', () => {
  const cases: [string, Uint8Array, RejectionCode, string?][] = [
    ['symlink', site({ name: 'link', type: '2' }), 'unsupported-entry-type', 'link'],
    ['hardlink', site({ name: 'hard', type: '1' }), 'unsupported-entry-type', 'hard'],
    ['char device', site({ name: 'tty', type: '3' }), 'unsupported-entry-type', 'tty'],
    ['fifo', site({ name: 'pipe', type: '6' }), 'unsupported-entry-type', 'pipe'],
    ['block device', site({ name: 'disk', type: '4' }), 'unsupported-entry-type', 'disk'],
    ['contiguous file', site({ name: 'c.bin', type: '7' }), 'unsupported-entry-type', 'c.bin'],
    ["pax global 'g'", site({ name: 'pax_global_header', type: 'g' }), 'unsupported-entry-type', 'pax_global_header'],
    [
      "pax 'x' path override",
      site(...pax({ path: '../escape.html' }, { name: 'innocent.html', body: 'x' })),
      'unsupported-entry-type',
      'PaxHeader/innocent.html',
    ],
    [
      "GNU 'L' long name",
      site(...gnuLongName(`${'deep/'.repeat(30)}page.html`, { body: 'x' })),
      'unsupported-entry-type',
      '././@LongLink',
    ],
    ['../ path', site({ name: '../evil.html', body: 'x' }), 'bad-path', '../evil.html'],
    ['nested .. segment', site({ name: 'assets/../../evil.html', body: 'x' }), 'bad-path', 'assets/../../evil.html'],
    ['absolute path', site({ name: '/etc/passwd', body: 'x' }), 'bad-path', '/etc/passwd'],
    ['backslash', site({ name: 'assets\\app.js', body: 'x' }), 'bad-path', 'assets\\app.js'],
    ['NUL in name', site({ name: 'index.html\0evil.js', body: 'x' }), 'bad-path'],
    ['control character', site({ name: 'a\nb.txt', body: 'x' }), 'bad-path', 'a\nb.txt'],
    ['empty segment', site({ name: 'assets//app.js', body: 'x' }), 'bad-path', 'assets//app.js'],
    ['file ending in /', site({ name: 'notadir/', body: 'x' }), 'bad-path', 'notadir/'],
    ['invalid UTF-8', site({ name: Uint8Array.of(0x61, 0xff, 0x62) }), 'bad-path'],
    ['index.html behind a UTF-8 BOM', gzip(tar([{ ...INDEX, name: '\uFEFFindex.html' }])), 'missing-index-html'],
    ['duplicate entries', site(INDEX), 'duplicate-path', 'index.html'],
    ['duplicate after ./ normalization', site({ name: './index.html', body: 'x' }), 'duplicate-path', 'index.html'],
    ['case collision', site({ name: 'A.html', body: 'a' }, { name: 'a.html', body: 'b' }), 'path-collision', 'a.html'],
    ['file then dir', site({ name: 'a', body: 'x' }, { name: 'a/b', body: 'y' }), 'path-collision', 'a/b'],
    ['dir then file', site({ name: 'a/b', body: 'y' }, { name: 'a', body: 'x' }), 'path-collision', 'a'],
    [
      'case collision on an implied dir',
      site({ name: 'Img/a.png' }, { name: 'img/b.png' }),
      'path-collision',
      'img/b.png',
    ],
    ['bad checksum', site({ name: 'x.txt', body: 'x', checksum: 1234 }), 'bad-header-checksum'],
    ['unknown magic', site({ name: 'x.txt', body: 'x', patch: [[257, 'nustar\0\0']] }), 'bad-header'],
    [
      'base-256 size',
      site({ name: 'x.bin', patch: [[124, Uint8Array.of(0x80, ...new Uint8Array(10), 1)]] }),
      'bad-header',
      'x.bin',
    ],
    ['directory with a size', site({ name: 'd/', type: '5', size: 1 }), 'bad-header', 'd/'],
    [
      'zero block then entry',
      gzip(concat(entry(INDEX), new Uint8Array(512), tar([{ name: 'late.txt', body: 'x' }]))),
      'bad-header',
    ],
    ['non-zero bytes after the tar EOF marker', gzip(concat(tar([INDEX]), bytes('junk'))), 'trailing-data'],
    ['missing index.html', gzip(tar([{ name: 'about.html', body: 'x' }])), 'missing-index-html'],
    ['nested-only dist/index.html', gzip(tar([{ name: 'dist/index.html', body: 'x' }])), 'missing-index-html'],
    ['index.html as a directory', gzip(tar([{ name: 'index.html/', type: '5' }])), 'missing-index-html'],
    ['truncated gzip bytes', happy.subarray(0, happy.length - 10), 'truncated'],
    ['truncated tar inside valid gzip', gzip(tar([INDEX]).subarray(0, 700)), 'truncated'],
    ['missing EOF marker', gzip(tar([INDEX], { eof: false })), 'truncated'],
    ['only one EOF block', gzip(concat(entry(INDEX), new Uint8Array(512))), 'truncated'],
    ['second gzip member with non-zero data', concat(happy, gzip(bytes('more'))), 'trailing-data'],
    ['corrupt gzip CRC', Uint8Array.from(happy, (b, i) => (i === happy.length - 8 ? b ^ 0xff : b)), 'gzip-corrupt'],
    ['non-gzip input', bytes('PK\u0003\u0004 this is a zip'), 'not-gzip'],
    ['empty input', new Uint8Array(), 'not-gzip'],
  ];

  it.each(cases)('%s', async (_, gz, reason, entryPath) => {
    expect(await validate(gz)).toStrictEqual(rejected(reason, entryPath));
  });

  it.each([
    ['junk bytes', bytes('JUNK')],
    ['zero-led junk', Uint8Array.of(0, 0, 0x4a, 0x55)],
    ['zero bytes', new Uint8Array(64)],
  ])('rejects %s after the gzip stream, whole or in 1-byte chunks', async (_, tail) => {
    const gz = concat(site(), tail);
    expect(await validate(gz)).toStrictEqual(rejected('trailing-data'));
    expect(await validateTarGz(chunked(gz, 1), sha256(gz))).toStrictEqual(rejected('trailing-data'));
  });

  it('rejects many chunks of zero bytes streamed after the gzip stream', async () => {
    const gz = concat(site(), new Uint8Array(200 * 1024));
    expect(await validateTarGz(chunked(gz, 4096), sha256(gz))).toStrictEqual(rejected('trailing-data'));
  });
});

describe('digest claim', () => {
  it('rejects a digest that does not match the bytes', async () => {
    expect(await validateTarGz(happy, sha256('something else'))).toStrictEqual(rejected('digest-mismatch'));
  });

  it.each(['abc', 'g'.repeat(64), `${sha256('x')}0`, ''])(
    'rejects malformed claim %j without reading input',
    async (claim) => {
      let pulled = false;
      const input = (async function* () {
        pulled = true;
        yield happy;
      })();
      expect(await validateTarGz(input, claim)).toStrictEqual(rejected('bad-digest-claim'));
      expect(pulled).toBe(false);
    },
  );
});

describe('size limits', () => {
  const plain = tar([INDEX]);
  const gz = gzip(plain);

  it('allows a decompressed size exactly at maxUncompressedBytes', async () => {
    expect(await validate(gz, { maxUncompressedBytes: plain.length })).toMatchObject({ ok: true });
    expect(await validate(gz, { maxUncompressedBytes: plain.length - 1 })).toStrictEqual(
      rejected('uncompressed-too-large'),
    );
  });

  it('allows a compressed size exactly at maxCompressedBytes', async () => {
    expect(await validate(gz, { maxCompressedBytes: gz.length })).toMatchObject({ ok: true });
    expect(await validate(gz, { maxCompressedBytes: gz.length - 1 })).toStrictEqual(rejected('compressed-too-large'));
  });

  it('rejects a header declaring 200 MiB under the default limit without reading its data', async () => {
    expect(DEFAULT_MAX_BYTES).toBe(100 * MiB);
    const gz = site({ name: 'big.bin', size: 200 * MiB });
    expect(gz.length).toBeLessThan(1024);
    expect(await validate(gz)).toStrictEqual(rejected('uncompressed-too-large', 'big.bin'));
  });

  it('rejects a gzip bomb under the default limit in under 2 s', async () => {
    const bomb = await gzipZeros(GiB);
    expect(bomb.length).toBeLessThan(2 * MiB);
    expect(await gunzippedLength(bomb)).toBeGreaterThanOrEqual(GiB);
    const start = performance.now();
    const result = await validate(bomb);
    const elapsed = performance.now() - start;
    expect(result).toStrictEqual(rejected('uncompressed-too-large'));
    expect(elapsed).toBeLessThan(2000);
  }, 30_000);
});

describe('programmer errors', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('throws RangeError for limit %s', async (bad) => {
    await expect(validateTarGz(happy, sha256(happy), { maxUncompressedBytes: bad })).rejects.toThrow(RangeError);
    await expect(validateTarGz(happy, sha256(happy), { maxCompressedBytes: bad })).rejects.toThrow(RangeError);
  });

  it.each([
    ['a string', 'not bytes'],
    ['null', null],
    ['an ArrayBuffer', new ArrayBuffer(8)],
  ])('throws TypeError for %s as input', async (_, input) => {
    await expect(validateTarGz(input as never, sha256(happy))).rejects.toThrow(TypeError);
  });

  it('throws TypeError for a stream that yields strings', async () => {
    const stream = Readable.from([Buffer.from(happy)], { objectMode: false });
    stream.setEncoding('latin1');
    await expect(validateTarGz(stream, sha256(happy))).rejects.toThrow(TypeError);
  });
});
