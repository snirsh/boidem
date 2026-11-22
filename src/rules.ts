// Site-content rules shared by the tar validator and the deploy manifest validator.

export type EntryKind = 'file' | 'dir';
export type RuleCode = 'bad-path' | 'duplicate-path' | 'path-collision' | 'missing-index-html';

export const MAX_SITE_BYTES = 100 * 1024 * 1024;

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

export class Rejection<C extends string = RuleCode> extends Error {
  readonly reason: C;
  readonly entry: string | undefined;
  constructor(reason: C, detail: string, entry?: string) {
    super(detail);
    this.reason = reason;
    this.entry = entry;
  }
}

const reject = (reason: RuleCode, detail: string, entry?: string): never => {
  throw new Rejection(reason, detail, entry);
};

// Returns undefined for the root directory entry, which carries nothing to store.
export function normalizePath(raw: string, kind: EntryKind): string | undefined {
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

// Each claimed path also claims its parents as directories. Paths that differ only in case collide.
export function pathClaims(): (path: string, kind: EntryKind) => void {
  const seen = new Map<string, { spelling: string; kind: EntryKind; explicit: boolean }>();
  return (path, kind) => {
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
  };
}

export function requireIndexHtml(paths: Iterable<string>): void {
  for (const path of paths) if (path === 'index.html') return;
  reject('missing-index-html', 'no index.html at the root');
}

export function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return CONTENT_TYPES.get(dot === -1 ? '' : name.slice(dot + 1).toLowerCase()) ?? 'application/octet-stream';
}
