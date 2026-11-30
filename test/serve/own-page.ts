import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import type { FixtureFile } from './fixtures.js';

export const HTML_TYPE = 'text/html; charset=utf-8';
export const CREDIT = 'Snir Sharristh';
const APP_PAGE_CSP = /^default-src 'none'; style-src '(sha256-[A-Za-z0-9+/]+={0,2})'; frame-ancestors 'none'$/;

export function expectOwnPage(html: string): void {
  expect(html.startsWith('<!doctype html>')).toBe(true);
  for (const part of [
    '<html lang="en">',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>',
    '<main>',
    '<footer>',
  ]) {
    expect(html).toContain(part);
  }
  const anchors = [...html.matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)].map(([, attrs, text]) => ({ attrs, text }));
  expect(anchors).toStrictEqual([{ attrs: ' href="https://snirsh.codes"', text: CREDIT }]);
  const footer = /<footer>(.*?)<\/footer>/s.exec(html)?.[1] ?? '';
  expect(footer.replace(/<[^>]+>/g, '')).toBe(`made by ${CREDIT}`);
  expect(html).not.toMatch(/<script|<link|<img|\bsrc=|url\(|@import/i);
}

const styleOf = (html: string): string => {
  const styles = [...html.matchAll(/<style>(.*?)<\/style>/gs)];
  expect(styles).toHaveLength(1);
  return styles[0]?.[1] ?? '';
};

export function expectAppPageCsp(csp: string | null | undefined, html: string): void {
  const hash = APP_PAGE_CSP.exec(csp ?? '')?.[1];
  expect(hash).toBe(`sha256-${createHash('sha256').update(styleOf(html)).digest('base64')}`);
}

const NON_UTF8 = new Uint8Array([
  0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0xe2, 0x82, 0x0a, 0x3c, 0x2f, 0x62, 0x6f, 0x64, 0x79, 0x3e,
]);
export const USER_FILES: Record<string, FixtureFile> = {
  'index.html': { body: '<!doctype html><html><body><h1>mine</h1></body></html>\n', contentType: HTML_TYPE },
  'bare.html': { body: '<!doctype html><title>no body close</title><p>hi', contentType: HTML_TYPE },
  'footer.html': {
    body: '<!doctype html><body><main>x</main><footer>made by someone else</footer></body>\n',
    contentType: HTML_TYPE,
  },
  'style.css': {
    body: 'footer { display: none }\nbody::after { content: "x" }\n',
    contentType: 'text/css; charset=utf-8',
  },
  'blob.bin': { body: NON_UTF8, contentType: 'application/octet-stream' },
};

export function expectUntouched(path: string, served: Buffer, contentLength: string | null | undefined): void {
  const stored = Buffer.from(USER_FILES[path]?.body ?? '');
  expect(served.equals(stored)).toBe(true);
  expect(createHash('sha256').update(served).digest('hex')).toBe(createHash('sha256').update(stored).digest('hex'));
  expect(contentLength).toBe(String(stored.length));
  expect(served.includes(CREDIT)).toBe(false);
}
