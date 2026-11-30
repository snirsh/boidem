import { createHash } from 'node:crypto';

const STYLE = [
  ':root{color-scheme:light dark;--fg:#1f1d1a;--muted:#57524b;--bg:#faf8f5}',
  '@media (prefers-color-scheme:dark){:root{--fg:#ece8e1;--muted:#b5aea4;--bg:#1a1917}}',
  'body{margin:0;min-height:100vh;box-sizing:border-box;padding:2rem;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3rem;text-align:center;background:var(--bg);color:var(--fg);font:1rem/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  'h1{margin:0;font-size:3rem;font-weight:600;letter-spacing:-.02em}',
  'p{margin:.5rem 0 0}',
  'footer{font-size:.875rem;color:var(--muted)}',
  'a{color:inherit;text-decoration:underline;text-underline-offset:.2em}',
  'a:focus-visible{outline:2px solid currentColor;outline-offset:3px;border-radius:2px}',
].join('');

export const PAGE_STYLE_SRC = `'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`;
export const TEXT_HTML = { 'content-type': 'text/html; charset=utf-8' };

export const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function ownPage({ title, heading, message }: { title: string; heading: string; message: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · boidem</title>
<style>${STYLE}</style>
</head>
<body>
<main><h1>${escape(heading)}</h1><p>${escape(message)}</p></main>
<footer>made by <a href="https://snirsh.codes">Snir Sharristh</a></footer>
</body>
</html>
`;
}

export const OWN_PAGES = {
  404: ownPage({ title: 'Not found', heading: '404', message: 'Nothing lives in this corner of the attic.' }),
  405: ownPage({ title: 'Method not allowed', heading: '405', message: 'The attic only answers GET and HEAD.' }),
  500: ownPage({
    title: 'Something broke',
    heading: '500',
    message: 'Something fell off a shelf. Try again in a moment.',
  }),
};
