import { OWN_PAGES, TEXT_HTML } from '../serve/page.js';
import { APP_SECURITY, appPage, responder } from '../serve/respond.js';
import type { ObjectStore } from '../storage/store.js';
import { FAVICON_SVG, HOME_STYLE_SRC, homePage } from './page.js';
import { showcaseReader } from './showcase.js';

// Only images from the site routes, and no script.
export const HOME_SECURITY = {
  ...APP_SECURITY,
  'content-security-policy': `default-src 'none'; style-src ${HOME_STYLE_SRC}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
};
const homeResponse = responder(HOME_SECURITY);

// GET / : the public, listed sites. A missing (no R2 env) or failing store shows a calm note, never an empty attic.
export function homeHandler(store: ObjectStore | null, options: { now?: () => number } = {}) {
  const reader = store && showcaseReader(store, options);
  return async (request: Request, pathname = '/'): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return appPage(405, 'none', { ...TEXT_HTML, allow: 'GET, HEAD' }, OWN_PAGES[405]);
    }
    if (pathname === '/favicon.svg') {
      return homeResponse(
        200,
        'home',
        { 'content-type': 'image/svg+xml' },
        request.method === 'HEAD' ? null : FAVICON_SVG,
      );
    }
    const showcase = reader && (await reader.read());
    const html = homePage(showcase ? { kind: 'sites', sites: showcase.sites } : { kind: 'unavailable' });
    return homeResponse(200, showcase ? 'home' : 'none', TEXT_HTML, request.method === 'HEAD' ? null : html);
  };
}
