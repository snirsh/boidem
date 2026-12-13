import { OWN_PAGES, PAGE_STYLE_SRC, TEXT_HTML } from './page.js';

export type CachePolicy = 'public' | 'home' | 'private' | 'none';

const CACHE_CONTROL: Record<CachePolicy, string> = {
  public: 'public, max-age=0, must-revalidate, s-maxage=60',
  // The CDN absorbs home traffic. No stale-while-revalidate: a site made private must leave / within the stated
  // window (60 s here plus the function's 30 s memo), not linger as stale content.
  home: 'public, max-age=0, s-maxage=60',
  private: 'private, no-store',
  none: 'no-store',
};
const SITE_SECURITY = {
  'content-security-policy':
    'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-popups-to-escape-sandbox',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
export const APP_SECURITY = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
const APP_PAGE_SECURITY = {
  ...APP_SECURITY,
  'content-security-policy': `default-src 'none'; style-src ${PAGE_STYLE_SRC}; frame-ancestors 'none'`,
};

export const responder =
  (security: Record<string, string>) =>
  (
    status: number,
    cache: CachePolicy,
    headers: Record<string, string> = {},
    body: BodyInit | null = null,
  ): Response => {
    const merged = new Headers(headers);
    merged.set('cache-control', CACHE_CONTROL[cache]);
    for (const [name, value] of Object.entries(security)) merged.set(name, value);
    return new Response(body, { status, headers: merged });
  };

export const siteResponse = responder(SITE_SECURITY);
export const appPage = responder(APP_PAGE_SECURITY);
export const appNotFound = (request: Request): Response =>
  appPage(404, 'none', TEXT_HTML, request.method === 'HEAD' ? null : OWN_PAGES[404]);
const appResponse = responder(APP_SECURITY);
export const appJson = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  appResponse(status, 'none', { 'content-type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(body));
