export type CachePolicy = 'public' | 'private' | 'none';

const CACHE_CONTROL: Record<CachePolicy, string> = {
  public: 'public, max-age=0, must-revalidate, s-maxage=60',
  private: 'private, no-store',
  none: 'no-store',
};
const SITE_SECURITY = {
  'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
export const APP_SECURITY = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
export const TEXT_PLAIN = { 'content-type': 'text/plain; charset=utf-8' };

const responder =
  (security: Record<string, string>) =>
  (status: number, cache: CachePolicy, headers: Record<string, string> = {}, body: BodyInit | null = null): Response => {
    const merged = new Headers(headers);
    merged.set('cache-control', CACHE_CONTROL[cache]);
    for (const [name, value] of Object.entries(security)) merged.set(name, value);
    return new Response(body, { status, headers: merged });
  };

export const siteResponse = responder(SITE_SECURITY);
const appResponse = responder(APP_SECURITY);
export const appNotFound = (): Response => appResponse(404, 'none', TEXT_PLAIN, 'Not found\n');
export const appJson = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  appResponse(status, 'none', { 'content-type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(body));
