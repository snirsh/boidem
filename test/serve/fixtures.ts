import { createHash } from 'node:crypto';
import type { ObjectSource } from '../../src/storage/store.js';

export type FixtureFile = { body: string | Uint8Array<ArrayBuffer>; contentType: string };

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

// The served ETag: the blob hash, then the first 8 hex digits of the hash of its content type.
export const etagOf = (body: string | Uint8Array, contentType: string): string =>
  `"${sha256(body)}.${sha256(contentType).slice(0, 8)}"`;

export const SITE_SECURITY = {
  'content-security-policy':
    'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-popups-to-escape-sandbox',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export const APP_SECURITY = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

export const pick = (headers: Headers, names: string[]): Record<string, string | null> =>
  Object.fromEntries(names.map((name) => [name, headers.get(name)]));

export function site(
  slug: string,
  files: Record<string, FixtureFile>,
  visibility: 'public' | 'private' = 'public',
  fields: Record<string, unknown> = {},
): Record<string, string | Uint8Array<ArrayBuffer>> {
  const entries = Object.entries(files).map(([path, f]) => [
    path,
    { sha256: sha256(f.body), contentType: f.contentType, size: Buffer.byteLength(f.body) },
  ]);
  const manifest = JSON.stringify({
    files: Object.fromEntries(entries),
    kind: 'site',
    renderer: null,
    createdAt: '2026-11-01T00:00:00Z',
    deviceId: 'laptop',
  });
  const deployId = sha256(manifest);
  const record = {
    current: deployId,
    previous: [],
    visibility,
    createdAt: '2026-11-01T00:00:00Z',
    lastSeen: '2026-11-20T00:00:00Z',
    ...fields,
  };
  return {
    [`slugs/${slug}.json`]: JSON.stringify(record),
    [`deployments/${deployId}.json`]: manifest,
    ...Object.fromEntries(Object.values(files).map((f) => [`blobs/${sha256(f.body)}`, f.body])),
  };
}

export function recording(source: ObjectSource): { keys: string[]; source: ObjectSource } {
  const keys: string[] = [];
  return {
    keys,
    source: {
      get(key) {
        keys.push(key);
        return source.get(key);
      },
    },
  };
}
