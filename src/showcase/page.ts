import { createHash } from 'node:crypto';
import { escape } from '../serve/page.js';
import { imageUrl } from './card.js';
import type { ShowcaseSite } from './showcase.js';

export type HomeState = { kind: 'sites'; sites: ShowcaseSite[] } | { kind: 'unavailable' };

// The attic palette and type of examples/hi. No web fonts: the page CSP allows no font source.
const STYLE = [
  ':root{color-scheme:light dark;--plaster:#eef0ea;--plaster-hi:#f8f9f5;--plaster-lo:#dfe4dc;--ink:#14222c;--ink-2:#3b4b56;--sun:#f0b429;--kraft:#d9c7a3;--box-ink:#14222c;--label:#f8f9f5;--shade:20 38 52;--focus:#14222c;',
  '--display:Futura,"Futura PT","Century Gothic","Avenir Next",Avenir,"Trebuchet MS",sans-serif;--body:"Avenir Next",Avenir,"Segoe UI","Noto Sans",system-ui,sans-serif;',
  '--mono:ui-monospace,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;--gut:clamp(20px,5vw,56px)}',
  '@media (prefers-color-scheme:dark){:root{--plaster:#0f1a21;--plaster-hi:#1a2932;--plaster-lo:#0a1217;--ink:#e9ece5;--ink-2:#a9b7bd;--sun:#f4bd3c;--kraft:#b39d70;--shade:0 0 0;--focus:#f4bd3c}}',
  '*,*::before,*::after{box-sizing:border-box}',
  'html{background:var(--plaster);color:var(--ink)}',
  'body{margin:0;min-height:100vh;display:flex;flex-direction:column;font:1rem/1.55 var(--body);-webkit-font-smoothing:antialiased}',
  '::selection{background:var(--sun);color:var(--box-ink)}',
  'a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.2em}',
  ':focus-visible{outline:3px solid var(--focus);outline-offset:3px;border-radius:2px}',
  '.wrap{width:100%;max-width:1180px;margin:0 auto;padding:0 var(--gut)}',
  'header.wrap{padding-top:28px}',
  '.brand{display:inline-flex;align-items:center;gap:10px;min-height:44px;font:700 1.375rem/1 var(--display);letter-spacing:-.01em}',
  '.brand svg{width:30px;height:30px;flex:none}',
  'main.wrap{flex:1;padding-top:clamp(32px,5vw,56px);padding-bottom:clamp(56px,9vw,112px)}',
  'h1{margin:0;max-width:13ch;font:700 clamp(2.5rem,6.4vw,4rem)/.98 var(--display);letter-spacing:-.03em;text-wrap:balance}',
  '.lede{margin:20px 0 0;max-width:44ch;font-size:clamp(1.0625rem,1.7vw,1.25rem);line-height:1.5;color:var(--ink-2);text-wrap:pretty}',
  '.shelf{list-style:none;margin:clamp(40px,5vw,56px) 0 0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,26rem),1fr));gap:clamp(40px,5vw,56px) clamp(24px,3vw,40px)}',
  '.site{position:relative;display:flex;flex-direction:column}',
  '.shot{order:-1;position:relative;aspect-ratio:16/10;margin-bottom:20px;border:2px solid var(--ink);border-radius:3px;background:var(--plaster-lo);overflow:hidden;',
  'transition:transform .35s cubic-bezier(.16,1,.3,1),box-shadow .35s cubic-bezier(.16,1,.3,1),border-color .2s}',
  '.shot img{display:block;width:100%;height:100%;object-fit:cover}',
  '.site:hover .shot,.site:focus-within .shot{transform:translateY(-4px);border-color:var(--sun);box-shadow:0 14px 28px -14px rgb(var(--shade)/.5)}',
  '.site h2{margin:0;font:500 1.5rem/1.2 var(--display);letter-spacing:-.01em;text-wrap:balance;overflow-wrap:anywhere}',
  '.site h2 a{text-decoration:none}',
  '.site h2 a::after{content:"";position:absolute;inset:-8px;border-radius:2px}',
  '.site:hover h2 a{text-decoration:underline}',
  '.site h2 a:focus-visible{outline:none}',
  '.site h2 a:focus-visible::after{outline:3px solid var(--focus);outline-offset:4px}',
  '.desc{margin:8px 0 0;max-width:60ch;color:var(--ink-2);text-wrap:pretty;overflow-wrap:anywhere}',
  '.path{margin:12px 0 0;font:.875rem/1.4 var(--mono);color:var(--ink-2)}',
  // Fallback art: a kraft box on a shelf, labelled with the slug, like the boxes in the hi page's attic.
  '.art{background:var(--plaster-hi)}',
  '.art::after{content:"";position:absolute;left:10%;right:10%;bottom:16%;height:2px;background:var(--ink)}',
  '.box{position:absolute;bottom:calc(16% + 2px);border:2px solid var(--ink);background:var(--kraft)}',
  '.box.main{left:50%;width:min(56%,16rem);height:52%;transform:translateX(-50%);display:flex;align-items:center;justify-content:center}',
  '.box.main::before{content:"";position:absolute;top:0;left:calc(50% - 1px);width:2px;height:34%;background:var(--box-ink);opacity:.35}',
  '.box.side{width:16%;height:26%;left:calc(50% + min(28%,8rem) - 2px)}',
  '.v1 .box.main{background:var(--sun)}',
  '.v1 .box.side{left:auto;right:calc(50% + min(28%,8rem) - 2px)}',
  // v2 stacks a small box on top of the big one instead of beside it.
  '.v2 .box.side{left:calc(50% - min(28%,8rem) + 12%);bottom:calc(16% + 2px + 52%);width:22%;height:22%;background:var(--sun)}',
  '.label{max-width:84%;padding:.15em .55em;border:2px solid var(--box-ink);background:var(--label);color:var(--box-ink);font:700 clamp(1rem,2.4vw,1.375rem)/1.15 var(--display);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.note{margin:clamp(40px,6vw,64px) 0 0;max-width:44ch;font-size:1.0625rem;color:var(--ink-2)}',
  'footer{border-top:2px solid var(--ink);background:var(--plaster-lo);font-size:.875rem;color:var(--ink-2)}',
  'footer .wrap{padding-top:8px;padding-bottom:8px}',
  'footer a{display:inline-block;padding:12px 0}',
  '@media (prefers-reduced-motion:reduce){.shot{transition:none}.site:hover .shot,.site:focus-within .shot{transform:none}}',
].join('');

export const HOME_STYLE_SRC = `'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`;

const MARK_SHAPES =
  '<rect width="32" height="32" rx="7" fill="#1c5a4e"/>' +
  '<rect x="5" y="6" width="22" height="9" rx="1" fill="#eef0ea"/><path d="M16 6v9" stroke="#1c5a4e" stroke-width="1.6"/>' +
  '<rect x="17.5" y="9" width="5" height="4.5" fill="#f0b429"/><rect x="10" y="18" width="12" height="14" fill="#eef0ea"/>';
const MARK = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false">${MARK_SHAPES}</svg>`;
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${MARK_SHAPES}</svg>\n`;

const LEDE = 'Sites Snir has put up with boidem, each at its own address on boidem.snirsh.codes.';
const EMPTY_LEDE = 'When Snir puts a site up with boidem, it shows up here.';

export function homePage(state: HomeState): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>What's up in the attic · boidem</title>
<meta name="description" content="${escape(LEDE)}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${STYLE}</style>
</head>
<body>
<header class="wrap"><span class="brand">${MARK}boidem</span></header>
<main class="wrap">
<h1>What’s up in the attic</h1>
<p class="lede">${escape(state.kind === 'sites' && state.sites.length > 0 ? LEDE : EMPTY_LEDE)}</p>
${body(state)}
</main>
<footer><div class="wrap">made by <a href="https://snirsh.codes">Snir Sharristh</a></div></footer>
</body>
</html>
`;
}

function body(state: HomeState): string {
  if (state.kind === 'unavailable') return '<p class="note">The attic ladder is stuck. Try again in a minute.</p>';
  if (state.sites.length === 0) return '<p class="note">Nothing is up here yet.</p>';
  // Only the first image that will render loads eagerly; the rest wait until they near the viewport.
  const eager = state.sites.findIndex((site) => imageSrc(site) !== null);
  return `<ul class="shelf">\n${state.sites.map((site, i) => card(site, i === eager)).join('\n')}\n</ul>`;
}

const imageSrc = (site: ShowcaseSite): string | null => (site.image === null ? null : imageUrl(site.slug, site.image));

function card(site: ShowcaseSite, eager: boolean): string {
  const href = `/${site.slug}/`;
  const name = (site.title && withoutBrand(site.title)) ?? site.slug;
  const src = imageSrc(site);
  const loading = eager ? 'fetchpriority="high"' : 'loading="lazy"';
  const shot =
    src === null
      ? `<div class="shot art v${variant(site.slug)}" aria-hidden="true"><span class="box side"></span><span class="box main"><span class="label">${escape(site.slug)}</span></span></div>`
      : `<div class="shot"><img src="${escape(src)}" alt="${escape(`Preview of ${name}`)}" width="640" height="400" ${loading} decoding="async"></div>`;
  const description = site.description === null ? '' : `<p class="desc">${escape(site.description)}</p>`;
  return `<li class="site"><h2><a href="${escape(href)}">${escape(name)}</a></h2>${description}<p class="path">${escape(href)}</p>${shot}</li>`;
}

// Every site lives on boidem, so a trailing "· boidem" in its title says nothing here.
const withoutBrand = (title: string): string | null => title.replace(/\s+[·|—–-]\s*boidem$/i, '').trim() || null;

// A stable pick of one of three box arrangements, so neighbouring fallbacks differ.
function variant(slug: string): number {
  let sum = 0;
  for (const c of slug) sum += c.charCodeAt(0);
  return sum % 3;
}
