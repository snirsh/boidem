import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, createGunzip, createGzip, gzipSync } from 'node:zlib';

export type EntrySpec = {
  name: string | Uint8Array;
  type?: string;
  body?: string | Uint8Array;
  size?: number;
  prefix?: string;
  format?: 'posix' | 'gnu';
  checksum?: number;
  patch?: [offset: number, value: string | Uint8Array][];
};

const BLOCK = 512;
const encoder = new TextEncoder();

export const bytes = (value: string | Uint8Array): Uint8Array =>
  typeof value === 'string' ? encoder.encode(value) : value;

export const concat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts);

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

export const gzip = (data: Uint8Array): Uint8Array => gzipSync(data);

const octal = (value: number, width: number): string => `${value.toString(8).padStart(width - 1, '0')}\0`;

export function header(spec: EntrySpec): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const put = (offset: number, value: string | Uint8Array) => block.set(bytes(value), offset);
  put(0, spec.name);
  put(100, octal(0o644, 8));
  put(108, octal(0, 8));
  put(116, octal(0, 8));
  put(124, octal(spec.size ?? bytes(spec.body ?? '').length, 12));
  put(136, octal(0, 12));
  put(156, spec.type ?? '0');
  put(257, spec.format === 'gnu' ? 'ustar  \0' : 'ustar\u000000');
  if (spec.prefix !== undefined) put(345, spec.prefix);
  for (const [offset, value] of spec.patch ?? []) put(offset, value);
  put(148, '        ');
  const sum = block.reduce((total, b) => total + b, 0);
  put(148, `${octal(spec.checksum ?? sum, 7)} `);
  return block;
}

export function entry(spec: EntrySpec): Uint8Array {
  const body = bytes(spec.body ?? '');
  return concat(header(spec), body, new Uint8Array((BLOCK - (body.length % BLOCK)) % BLOCK));
}

export function tar(entries: EntrySpec[], { eof = true } = {}): Uint8Array {
  return concat(...entries.map(entry), new Uint8Array(eof ? 2 * BLOCK : 0));
}

function paxRecord(key: string, value: string): string {
  const rest = encoder.encode(` ${key}=${value}\n`).length;
  let length = rest + 1;
  while (String(length).length + rest !== length) length = String(length).length + rest;
  return `${length} ${key}=${value}\n`;
}

export function pax(records: Record<string, string>, target: EntrySpec & { name: string }): EntrySpec[] {
  const body = Object.entries(records)
    .map(([key, value]) => paxRecord(key, value))
    .join('');
  return [{ name: `PaxHeader/${target.name}`, type: 'x', body }, target];
}

export function gnuLongName(longName: string, target: Omit<EntrySpec, 'name'>): EntrySpec[] {
  return [
    { name: '././@LongLink', type: 'L', body: `${longName}\0` },
    { ...target, name: longName.slice(0, 100) },
  ];
}

export function chunked(data: Uint8Array, size: number): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
    })(),
  );
}

export async function gzipZeros(total: number): Promise<Uint8Array> {
  const zeros = new Uint8Array(1024 * 1024);
  const out: Uint8Array[] = [];
  await pipeline(
    function* () {
      for (let left = total; left > 0; left -= zeros.length) yield zeros.subarray(0, Math.min(left, zeros.length));
    },
    createGzip({ level: constants.Z_BEST_COMPRESSION }),
    async (compressed: AsyncIterable<Uint8Array>) => {
      for await (const chunk of compressed) out.push(chunk);
    },
  );
  return concat(...out);
}

export async function gunzippedLength(data: Uint8Array): Promise<number> {
  let length = 0;
  await pipeline([data], createGunzip(), async (inflated: AsyncIterable<Uint8Array>) => {
    for await (const chunk of inflated) length += chunk.length;
  });
  return length;
}
