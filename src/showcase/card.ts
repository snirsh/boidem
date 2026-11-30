import { parseSitePath, SITE_ORIGIN } from '../serve/site.js';
import type { ManifestFile } from '../storage/store.js';

// What a site says about itself, read from its own index.html. Every field is plain text, never markup.
export type Head = { title: string | null; description: string | null; ogImage: string | null };

export const MAX_HEAD_BYTES = 64 * 1024;
export const TITLE_MAX = 80;
export const DESCRIPTION_MAX = 160;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_ATTRIBUTE = 2048;
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/gif']);
// Root files a site can ship instead of declaring og:image, in order of preference.
export const STILLS = [
  'og.png',
  'og.jpg',
  'og.webp',
  'preview.png',
  'preview.jpg',
  'preview.webp',
  'still.png',
  'still.jpg',
  'still.webp',
];
// Elements whose text is not markup, so a "<title>" inside them is not the page title.
const RAW_TEXT = new Set([
  'script',
  'style',
  'template',
  'textarea',
  'noscript',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);
const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
};
// C0/C1 controls, bidi overrides and isolates, zero-width characters, and the BOM.
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

export function parseHead(html: string): Head {
  const head: Record<'title' | 'ogTitle' | 'description' | 'ogDescription' | 'ogImage', string | null> = {
    title: null,
    ogTitle: null,
    description: null,
    ogDescription: null,
    ogImage: null,
  };
  const lower = html.toLowerCase();
  let i = 0;
  while ((i = lower.indexOf('<', i)) !== -1) {
    if (lower.startsWith('<!--', i)) {
      const end = lower.indexOf('-->', i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const name = /^<(\/?[a-z][^\s/>]*)/.exec(lower.slice(i, i + 32))?.[1];
    if (name === undefined) {
      i++;
      continue;
    }
    if (name === 'body' || name === '/head') break;
    const tagEnd = scanTag(html, i + 1 + name.length);
    if (name === 'meta') {
      const attrs = attributes(html.slice(i + 1 + name.length, tagEnd));
      const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
      const content = attrs.get('content');
      const slot = (
        {
          description: 'description',
          'og:description': 'ogDescription',
          'og:title': 'ogTitle',
          'og:image': 'ogImage',
          'og:image:url': 'ogImage',
        } as const
      )[key];
      if (slot && content !== undefined && head[slot] === null) head[slot] = content;
    }
    if (name === 'title' || RAW_TEXT.has(name)) {
      const close = lower.indexOf(`</${name}`, tagEnd);
      const textEnd = close === -1 ? html.length : close;
      if (name === 'title' && head.title === null) head.title = html.slice(tagEnd + 1, textEnd).slice(0, MAX_ATTRIBUTE);
      i = textEnd;
      continue;
    }
    i = tagEnd + 1;
  }
  return {
    title: clean(head.title, TITLE_MAX) ?? clean(head.ogTitle, TITLE_MAX),
    description: clean(head.description, DESCRIPTION_MAX) ?? clean(head.ogDescription, DESCRIPTION_MAX),
    ogImage: head.ogImage === null ? null : decodeEntities(head.ogImage).trim() || null,
  };
}

// Index of the '>' that closes the tag, skipping quoted attribute values. html.length if it never closes.
function scanTag(html: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    }
  }
  return html.length;
}

function attributes(source: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const pattern = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"?|'([^']*)'?|([^\s>]+)))?/g;
  for (const [, name = '', double, single, bare] of source.matchAll(pattern)) {
    const key = name.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, (double ?? single ?? bare ?? '').slice(0, MAX_ATTRIBUTE));
  }
  return attrs;
}

export function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));?/gi,
    (match, hex?: string, dec?: string, name?: string) => {
      if (name !== undefined) return NAMED[name.toLowerCase()] ?? match;
      const code = Number.parseInt(hex ?? dec ?? '', hex === undefined ? 10 : 16);
      const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return valid ? String.fromCodePoint(code) : '�';
    },
  );
}

// Plain text, one line, at most max characters (code points), cut at a word where one is near.
export function clean(raw: string | null, max: number): string | null {
  if (raw === null) return null;
  const text = decodeEntities(raw).replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  const chars = [...text];
  if (chars.length <= max) return text || null;
  const cut = chars.slice(0, max - 1).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// The same-origin URL a card loads its image from, or null when path would not serve as that exact file.
export function imageUrl(slug: string, path: string): string | null {
  const url = `/${slug}/${path.split('/').map(encodeURIComponent).join('/')}`;
  const target = parseSitePath(url);
  return target.kind === 'lookup' && target.slug === slug && target.path === path ? url : null;
}

// The site's own raster image for its card: og:image when it names a file in this deployment, else a conventional still.
export function pickImage(
  slug: string,
  files: ReadonlyMap<string, ManifestFile>,
  ogImage: string | null,
): string | null {
  const usable = (path: string | null): path is string => {
    const file = path === null ? undefined : files.get(path);
    const type = file?.contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    return (
      !!file &&
      RASTER_TYPES.has(type) &&
      file.size > 0 &&
      file.size <= MAX_IMAGE_BYTES &&
      imageUrl(slug, path!) !== null
    );
  };
  const declared = ogImage === null ? null : sameSitePath(slug, ogImage);
  if (usable(declared)) return declared;
  return STILLS.find(usable) ?? null;
}

function sameSitePath(slug: string, reference: string): string | null {
  const url = URL.parse(reference, `${SITE_ORIGIN}/${slug}/`);
  if (url?.origin !== SITE_ORIGIN) return null;
  const target = parseSitePath(url.pathname);
  return target.kind === 'lookup' && target.slug === slug ? target.path : null;
}
