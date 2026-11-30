import { describe, expect, it } from 'vitest';
import {
  clean,
  DESCRIPTION_MAX,
  imageUrl,
  MAX_IMAGE_BYTES,
  parseHead,
  pickImage,
  TITLE_MAX,
} from '../../src/showcase/card.js';
import type { ManifestFile } from '../../src/storage/store.js';

const file = (contentType: string, size = 100): ManifestFile => ({ sha256: 'a'.repeat(64), contentType, size });
const files = (entries: Record<string, ManifestFile>) => new Map(Object.entries(entries));

describe('parseHead', () => {
  it('reads the title, description and og:image from a head', () => {
    const html = `<!doctype html><html><head>
      <meta charset="utf-8"><title>  The   specimen · boidem </title>
      <meta name="Description" content="A site in a jar.">
      <meta property="og:image" content="still.webp"></head><body><title>not this</title></body></html>`;
    expect(parseHead(html)).toStrictEqual({
      title: 'The specimen · boidem',
      description: 'A site in a jar.',
      ogImage: 'still.webp',
    });
  });

  it('decodes entities, drops invisible and bidi characters, and collapses whitespace', () => {
    const html = `<title>a &amp; b &lt;i&gt; &#x41;&#66; &copy; &bogus; &#0; ‮evil‬\n\tz</title>
      <meta content='it&#39;s &quot;fine&quot;' name=description>`;
    expect(parseHead(html)).toStrictEqual({
      title: 'a & b <i> AB © &bogus; � evil z',
      description: 'it\'s "fine"',
      ogImage: null,
    });
  });

  it('ignores titles and metas inside comments, scripts, styles and templates', () => {
    const html = `<!-- <title>comment</title> --><script>"<title>script</title>"</script>
      <style>/* <meta name="description" content="style"> */</style><template><title>t</title></template>
      <title>real</title>`;
    expect(parseHead(html)).toStrictEqual({ title: 'real', description: null, ogImage: null });
  });

  it('keeps a quoted > inside an attribute and keeps the first of each field', () => {
    const html = `<meta name="description" content="a > b"><meta name="description" content="second"><title>one</title><title>two</title>`;
    expect(parseHead(html)).toMatchObject({ title: 'one', description: 'a > b' });
  });

  it('falls back to og:title and og:description', () => {
    const html = `<meta property="og:title" content="OG"><meta property="og:description" content="from og">`;
    expect(parseHead(html)).toStrictEqual({ title: 'OG', description: 'from og', ogImage: null });
  });

  it('truncates long fields at a word, within the limits', () => {
    const word = 'attic ';
    const head = parseHead(`<title>${word.repeat(40)}</title><meta name="description" content="${'x'.repeat(5000)}">`);
    expect([...head.title!].length).toBeLessThanOrEqual(TITLE_MAX);
    expect(head.title!.endsWith('attic…')).toBe(true);
    expect([...head.description!]).toHaveLength(DESCRIPTION_MAX);
  });

  it('survives unterminated markup and junk', () => {
    for (const html of [
      '<title>open',
      '<meta content="x',
      '<!-- never closed <title>x</title>',
      '<<<>>><',
      '',
      '<title></title>',
    ]) {
      expect(() => parseHead(html)).not.toThrow();
    }
    expect(parseHead('<title>open').title).toBe('open');
    expect(parseHead('<title> ​ </title>').title).toBeNull();
  });

  it('returns hostile text as text for the renderer to escape', () => {
    const head = parseHead(
      `<title>"&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title><meta name="description" content="<img src=x onerror=alert(1)>">`,
    );
    expect(head).toStrictEqual({
      title: '"><script>alert(1)</script>',
      description: '<img src=x onerror=alert(1)>',
      ogImage: null,
    });
  });
});

describe('clean', () => {
  it('counts code points, not UTF-16 units', () => {
    expect(clean('🦉'.repeat(TITLE_MAX), TITLE_MAX)).toBe('🦉'.repeat(TITLE_MAX));
  });
});

describe('pickImage', () => {
  const site = files({
    'index.html': file('text/html; charset=utf-8'),
    'img/og.png': file('image/png'),
    'still.webp': file('image/webp'),
    'art.svg': file('image/svg+xml; charset=utf-8'),
    'big.png': file('image/png', MAX_IMAGE_BYTES + 1),
    'empty.png': file('image/png', 0),
  });

  it.each([
    ['img/og.png', 'img/og.png'],
    ['./img/og.png', 'img/og.png'],
    ['/s/img/og.png', 'img/og.png'],
    ['https://boidem.snirsh.codes/s/img/og.png?v=2#x', 'img/og.png'],
    ['img/%6fg.png', 'img/og.png'],
  ])('resolves og:image %s to the same-site file %s', (og, expected) => {
    expect(pickImage('s', site, og)).toBe(expected);
  });

  it.each([
    'javascript:alert(1)',
    '//evil.example/x.png',
    'https://evil.example/s/img/og.png',
    'http://boidem.snirsh.codes/s/img/og.png',
    '../other/img/og.png',
    '/other/img/og.png',
    '/s/../other/img/og.png',
    'data:image/png;base64,AAAA',
    'art.svg',
    'big.png',
    'empty.png',
    'index.html',
    'missing.png',
    '"><script>alert(1)</script>',
    'img%2fog.png',
  ])('refuses og:image %s and falls back to the conventional still', (og) => {
    expect(pickImage('s', site, og)).toBe('still.webp');
  });

  it('returns null when nothing usable exists', () => {
    expect(
      pickImage('s', files({ 'index.html': file('text/html'), 'still.svg': file('image/svg+xml') }), null),
    ).toBeNull();
  });

  it('prefers og.png over preview and still', () => {
    expect(
      pickImage(
        's',
        files({ 'still.webp': file('image/webp'), 'og.png': file('image/png'), 'preview.jpg': file('image/jpeg') }),
        null,
      ),
    ).toBe('og.png');
  });
});

describe('imageUrl', () => {
  it('encodes each segment and refuses paths the site route would not serve as the same file', () => {
    expect(imageUrl('s', 'a b/c#d.png')).toBe('/s/a%20b/c%23d.png');
    expect(imageUrl('s', '../x.png')).toBeNull();
    expect(imageUrl('s', 'a/%2e%2e/x.png')).toBeNull();
    expect(imageUrl('_b', 'x.png')).toBeNull();
  });
});
