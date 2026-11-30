import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleSiteRequest } from '../../src/serve/site.js';
import { homeHandler } from '../../src/showcase/home.js';
import { memoryStore } from '../../src/storage/memory.js';
import { createSiteStore, type ObjectStore } from '../../src/storage/store.js';
import { SITE_SECURITY, site } from '../serve/fixtures.js';
import { listen } from '../serve/http.js';

const HTML = 'text/html; charset=utf-8';
const NOW = Date.UTC(2026, 10, 23, 12);
const HOME_CSP =
  /^default-src 'none'; style-src '(sha256-[A-Za-z0-9+/]+={0,2})'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/;
const HOSTILE_TITLE = '"><script>alert(1)</script>';
const HOSTILE_DESCRIPTION = '<img src=x onerror=alert(1)> \' " & javascript:alert(2)';
const page = (head: string) => ({
  body: `<!doctype html><html><head>${head}</head><body></body></html>\n`,
  contentType: HTML,
});
const png = { body: 'png-bytes', contentType: 'image/png' };

const SEED = {
  ...site('shot', {
    'index.html': page('<title>With a shot</title><meta property="og:image" content="img/og.png">'),
    'img/og.png': png,
  }),
  ...site('still', {
    'index.html': page('<title>With a still</title><meta name="description" content="Has still.webp">'),
    'still.webp': { body: 'webp', contentType: 'image/webp' },
  }),
  ...site('plain', { 'index.html': page('') }),
  ...site('secret', { 'index.html': page('<title>Private diary</title>'), 'still.png': png }, 'private'),
  ...site('quiet', { 'index.html': page('<title>Unlisted thing</title>') }, 'public', { listed: false }),
  ...site('evil', {
    'index.html': page(
      `<title>${HOSTILE_TITLE.replace(/</g, '&lt;')}</title><meta name="description" content="${HOSTILE_DESCRIPTION.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">` +
        '<meta property="og:image" content="javascript:alert(3)">',
    ),
    'x.png': png,
  }),
  ...site('sneaky', {
    'index.html': page('<title>Sneaky</title><meta property="og:image" content="//evil.example/x.png">'),
  }),
  ...site('climber', {
    'index.html': page('<title>Climber</title><meta property="og:image" content="../shot/img/og.png">'),
  }),
};

async function get(store: ObjectStore | null, method = 'GET') {
  const res = await homeHandler(store, { now: () => NOW })(new Request('https://boidem.snirsh.codes/', { method }));
  return { status: res.status, headers: res.headers, html: await res.text() };
}

const imgs = (html: string) => [...html.matchAll(/<img\b[^>]*>/g)].map(([tag]) => tag);
const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const headings = (html: string) =>
  [...html.matchAll(/<h2><a href="([^"]*)">([^<]*)<\/a><\/h2>/g)].map(([, href, text]) => ({ href, text }));

describe('GET /', () => {
  it('shows every public, listed site and no private or unlisted one', async () => {
    const { status, html } = await get(memoryStore(SEED));
    expect(status).toBe(200);
    expect(
      headings(html)
        .map((h) => h.href)
        .sort(),
    ).toStrictEqual(['/climber/', '/evil/', '/plain/', '/shot/', '/sneaky/', '/still/']);
    for (const hidden of ['secret', 'Private diary', 'quiet', 'Unlisted thing']) expect(html).not.toContain(hidden);
  });

  it('sends the strict home CSP with the hash of its one style, and never the site sandbox', async () => {
    const { headers, html } = await get(memoryStore(SEED));
    const csp = headers.get('content-security-policy') ?? '';
    const styles = [...html.matchAll(/<style>(.*?)<\/style>/gs)].map((m) => m[1] ?? '');
    expect(styles).toHaveLength(1);
    expect(HOME_CSP.exec(csp)?.[1]).toBe(`sha256-${createHash('sha256').update(styles[0]!).digest('base64')}`);
    expect(csp).not.toContain('sandbox');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('referrer-policy')).toBe('no-referrer');
    expect(headers.get('content-type')).toBe(HTML);
    expect(headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
  });

  it('runs and embeds nothing from a site: no script, frame, inline handler, style attribute or foreign URL', async () => {
    const { html } = await get(memoryStore(SEED));
    const tags = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*>/gi)].map((m) => m[0]);
    const names = new Set(tags.map((tag) => /^<([a-z0-9]+)/i.exec(tag)![1]!.toLowerCase()));
    expect(
      [...names].filter(
        (n) =>
          ![
            'html',
            'head',
            'meta',
            'title',
            'link',
            'style',
            'body',
            'header',
            'span',
            'svg',
            'rect',
            'path',
            'main',
            'h1',
            'p',
            'ul',
            'li',
            'h2',
            'a',
            'div',
            'img',
            'footer',
          ].includes(n),
      ),
    ).toStrictEqual([]);
    for (const tag of tags) expect(tag).not.toMatch(/\son[a-z]+=|\sstyle=/i);
    expect(html).not.toMatch(/url\(|@import/i);
    for (const [, url = ''] of html.matchAll(/\b(?:href|src)="([^"]*)"/g)) {
      expect(
        url === 'https://snirsh.codes' ||
          url === '/favicon.svg' ||
          /^\/[a-z0-9][a-z0-9-]*\/[^/]/.test(url) ||
          /^\/[a-z0-9][a-z0-9-]*\/$/.test(url),
      ).toBe(true);
    }
  });

  it('escapes hostile titles and descriptions into text', async () => {
    const { html } = await get(memoryStore(SEED));
    const evil = headings(html).find((h) => h.href === '/evil/');
    expect(evil?.text).toBe('&#34;&#62;&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(html).toContain(
      '<p class="desc">&#60;img src=x onerror=alert(1)&#62; &#39; &#34; &#38; javascript:alert(2)</p>',
    );
  });

  it('loads card images only as same-site files under their own slug, sized, the first eager and the rest lazy', async () => {
    const { html } = await get(memoryStore(SEED));
    const tags = imgs(html);
    expect(tags.map((t) => attr(t, 'src')).sort()).toStrictEqual(['/shot/img/og.png', '/still/still.webp']);
    for (const [i, tag] of tags.entries()) {
      expect([attr(tag, 'width'), attr(tag, 'height'), attr(tag, 'decoding')]).toStrictEqual(['640', '400', 'async']);
      expect(attr(tag, 'loading')).toBe(i === 0 ? undefined : 'lazy');
      expect(attr(tag, 'alt')).toMatch(/^Preview of /);
    }
  });

  it('draws decorative fallback art, hidden from assistive tech, for sites without an image', async () => {
    const { html } = await get(memoryStore(SEED));
    const arts = [
      ...html.matchAll(/<div class="shot art v\d" aria-hidden="true">.*?<span class="label">([^<]*)<\/span>/g),
    ].map((m) => m[1]);
    expect(arts.sort()).toStrictEqual(['climber', 'evil', 'plain', 'sneaky']);
  });

  it('serves every image it links with the site sandbox, not the home CSP', async () => {
    const store = memoryStore(SEED);
    const { html } = await get(store);
    for (const src of imgs(html).map((t) => attr(t, 'src')!)) {
      const res = await handleSiteRequest(
        new Request(`https://boidem.snirsh.codes${src}`),
        src,
        createSiteStore(store),
      );
      expect(res.status).toBe(200);
      for (const [name, value] of Object.entries(SITE_SECURITY)) expect(res.headers.get(name)).toBe(value);
    }
  });

  it('uses the slug as the heading when a site has no title, and keeps one h1', async () => {
    const { html } = await get(memoryStore(SEED));
    expect(headings(html)).toContainEqual({ href: '/plain/', text: 'plain' });
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).toContain(
      '<footer><div class="wrap">made by <a href="https://snirsh.codes">Snir Sharristh</a></div></footer>',
    );
  });

  it('shows a calm empty state with no list when nothing is public', async () => {
    for (const store of [memoryStore(), memoryStore(site('secret', { 'index.html': page('') }, 'private'))]) {
      const { status, html } = await get(store);
      expect(status).toBe(200);
      expect(html).toContain('<p class="note">Nothing is up here yet.</p>');
      expect(html).toContain('<p class="lede">When Snir puts a site up with boidem, it shows up here.</p>');
      expect(html).not.toContain('<ul');
    }
  });

  it('says it is unavailable, not empty, when storage is not configured', async () => {
    const { status, headers, html } = await get(null);
    expect([status, headers.get('cache-control')]).toStrictEqual([200, 'no-store']);
    expect(html).toContain('<p class="note">The attic ladder is stuck. Try again in a minute.</p>');
  });

  it('shows a calm note, not a 500, when storage is down, and does not let the CDN keep it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const down: ObjectStore = { ...memoryStore(SEED), get: () => Promise.reject(new Error('R2 down')) };
    const { status, headers, html } = await get(down);
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('content-security-policy')).toMatch(HOME_CSP);
    expect(html).toContain('<p class="note">The attic ladder is stuck. Try again in a minute.</p>');
    vi.restoreAllMocks();
  });

  it('serves its icon as a script-free SVG under the home CSP, and treats any other path as the home page', async () => {
    const handle = homeHandler(memoryStore(SEED), { now: () => NOW });
    const icon = await handle(new Request('https://boidem.snirsh.codes/'), '/favicon.svg');
    expect([icon.status, icon.headers.get('content-type'), icon.headers.get('content-security-policy')]).toEqual([
      200,
      'image/svg+xml',
      expect.stringMatching(HOME_CSP),
    ]);
    expect(await icon.text()).toMatch(
      /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 32 32">(<rect [^>]*\/>|<path [^>]*\/>)+<\/svg>\n$/,
    );
  });

  it('answers HEAD with headers only and other methods with a 405', async () => {
    const head = await get(memoryStore(SEED), 'HEAD');
    expect([head.status, head.html, head.headers.get('content-security-policy')]).toEqual([
      200,
      '',
      expect.stringMatching(HOME_CSP),
    ]);
    const post = await get(memoryStore(SEED), 'POST');
    expect([post.status, post.headers.get('allow'), post.headers.get('cache-control')]).toStrictEqual([
      405,
      'GET, HEAD',
      'no-store',
    ]);
    expect(post.headers.get('content-security-policy')).toMatch(
      /^default-src 'none'; style-src 'sha256-[^']+'; frame-ancestors 'none'$/,
    );
  });
});

describe('api/home', () => {
  const BUCKET_PREFIX = '/boidem/';
  let send: Awaited<ReturnType<typeof listen>>['send'];
  let close: () => Promise<unknown>;
  beforeAll(async () => {
    vi.stubEnv('R2_ACCOUNT_ID', 'acct0123');
    vi.stubEnv('R2_ACCESS_KEY_ID', 'AKIDEXAMPLE');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'not-a-real-secret');
    vi.stubEnv('R2_BUCKET', 'boidem');
    const store = memoryStore(SEED);
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      if (url.searchParams.get('list-type') === '2') {
        const keys = await store.list(url.searchParams.get('prefix') ?? '');
        return new Response(
          `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`,
        );
      }
      const key = decodeURIComponent(url.pathname.slice(BUCKET_PREFIX.length));
      if (init?.method === 'PUT') {
        const put = await store.putJson(key, String(init.body));
        return new Response(null, { headers: { etag: put === 'precondition-failed' ? '' : put.etag } });
      }
      const object = await store.get(key);
      if (!object) return new Response(null, { status: 404 });
      return new Response(object.body, { headers: { 'content-length': String(object.size), etag: object.etag } });
    });
    ({ send, close } = await listen((await import('../../api/home.js')).default));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await close();
  });

  it('serves the showcase from R2 through the Vercel entry point', async () => {
    const res = await send('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toMatch(HOME_CSP);
    expect(res.body.toString()).toContain('<a href="/still/">With a still</a>');
    expect(res.body.toString()).not.toContain('Private diary');
  });
});
