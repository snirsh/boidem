import { createHash } from 'node:crypto';
import type { ManifestFile, SiteStore } from '../storage/store.js';
import { OWN_PAGES, TEXT_HTML } from './page.js';
import { siteResponse } from './respond.js';

export type SitePath =
  | { kind: 'not-found' }
  | { kind: 'redirect'; location: string }
  | { kind: 'lookup'; slug: string; path: string };
type Outcome =
  | { kind: 'not-found' }
  | { kind: 'redirect'; location: string }
  | { kind: 'method-not-allowed' }
  | { kind: 'error' }
  | { kind: 'not-modified'; file: ManifestFile }
  | { kind: 'file'; file: ManifestFile; body: ReadableStream<Uint8Array> | null };

export const SITE_ORIGIN = 'https://boidem.snirsh.codes';
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const RESERVED = new Set(['_b', 'api', 'admin', 'login', 'static', 'favicon.ico', 'robots.txt', '.well-known']);
const UNSAFE_SEGMENT = /[/\\\x00-\x1f\x7f]|%(2e|2f|5c|00)/i;
const NOT_FOUND = { kind: 'not-found' } as const;

export const isSiteSlug = (slug: string): boolean => SLUG.test(slug) && !RESERVED.has(slug);

export function parseSitePath(pathname: string): SitePath {
  const [lead, slug, ...rest] = pathname.split('/');
  if (lead !== '' || slug === undefined || !isSiteSlug(slug)) return NOT_FOUND;
  if (rest.length === 0) return { kind: 'redirect', location: `/${slug}/` };
  const segments: string[] = [];
  for (const raw of rest.at(-1) === '' ? [...rest.slice(0, -1), 'index.html'] : rest) {
    const segment = decode(raw);
    if (
      segment === undefined ||
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      UNSAFE_SEGMENT.test(segment)
    ) {
      return NOT_FOUND;
    }
    segments.push(segment);
  }
  return { kind: 'lookup', slug, path: segments.join('/') };
}

// target is the raw request-target. request.url has already resolved dot segments, so routing must not read it.
export async function handleSiteRequest(request: Request, target: string, store: SiteStore | null): Promise<Response> {
  return render(await resolve(request, target, store));
}

async function resolve(request: Request, rawTarget: string, store: SiteStore | null): Promise<Outcome> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return { kind: 'method-not-allowed' };
  const target = parseSitePath(rawTarget.split('?', 1)[0] ?? '');
  if (target.kind !== 'lookup') return target;
  if (!store) return NOT_FOUND;
  try {
    const record = await store.getSlug(target.slug);
    if (!record || record.visibility === 'private') return NOT_FOUND;
    const manifest = await store.getManifest(record.current);
    if (!manifest) throw new Error(`deployment ${record.current} of ${target.slug} is missing`);
    const stored = manifest.files.get(target.path);
    if (!stored) return NOT_FOUND;
    // Manifests keep .mp3 as application/octet-stream: the type is hashed into deployIds that installed CLIs compute.
    const file = /\.mp3$/i.test(target.path) ? { ...stored, contentType: 'audio/mpeg' } : stored;
    if (matches(request.headers.get('if-none-match'), etag(file))) return { kind: 'not-modified', file };
    if (request.method === 'HEAD') return { kind: 'file', file, body: null };
    const blob = await store.getBlob(file.sha256);
    if (!blob) throw new Error(`blob ${file.sha256} is missing`);
    if (blob.size !== file.size) {
      await blob.body.cancel();
      throw new Error(`blob ${file.sha256} is ${blob.size} bytes, manifest says ${file.size}`);
    }
    return { kind: 'file', file, body: blob.body };
  } catch (err) {
    console.error(err);
    return { kind: 'error' };
  }
}

function render(outcome: Outcome): Response {
  switch (outcome.kind) {
    case 'file': {
      const { file, body } = outcome;
      const headers: Record<string, string> = {
        'content-type': file.contentType,
        etag: etag(file),
        'content-length': String(file.size),
      };
      // A sandboxed page is an opaque origin, so browsers ignore <a download> on its links and navigate instead, and in
      // Chrome a sandboxed media document cannot load its own file. attachment makes that navigation a download;
      // <audio> ignores it.
      if (file.contentType === 'audio/mpeg') headers['content-disposition'] = 'attachment';
      return siteResponse(200, 'public', headers, body);
    }
    case 'not-modified':
      return siteResponse(304, 'public', { etag: etag(outcome.file) });
    case 'redirect':
      return siteResponse(308, 'none', { location: outcome.location });
    case 'not-found':
      return siteResponse(404, 'none', TEXT_HTML, OWN_PAGES[404]);
    case 'method-not-allowed':
      return siteResponse(405, 'none', { ...TEXT_HTML, allow: 'GET, HEAD' }, OWN_PAGES[405]);
    case 'error':
      return siteResponse(500, 'none', TEXT_HTML, OWN_PAGES[500]);
  }
}

function decode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

// The content type is part of the representation, and a 304 cannot update it in the browser's cache.
const etag = (file: ManifestFile): string =>
  `"${file.sha256}.${createHash('sha256').update(file.contentType).digest('hex').slice(0, 8)}"`;

function matches(ifNoneMatch: string | null, tag: string): boolean {
  if (ifNoneMatch === null) return false;
  return ifNoneMatch.split(',').some((candidate) => {
    const value = candidate.trim();
    return value === '*' || value.replace(/^W\//, '') === tag;
  });
}
