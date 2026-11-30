import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deploymentJson, validateManifest } from '../src/manifest.js';
import { parseManifest } from '../src/storage/store.js';

const h = (s: string) => createHash('sha256').update(s).digest('hex');
const entries = [
  { path: 'index.html', type: 'file', size: 4, sha256: h('html') },
  { path: 'assets', type: 'dir', size: 0 },
  { path: 'assets/app.js', type: 'file', size: 2, sha256: h('js') },
];

describe('validateManifest', () => {
  it('derives the deployId from the canonical JSON of the sorted files, independent of entry order', () => {
    const canonical = JSON.stringify({
      files: {
        'assets/app.js': { contentType: 'text/javascript; charset=utf-8', sha256: h('js'), size: 2 },
        'index.html': { contentType: 'text/html; charset=utf-8', sha256: h('html'), size: 4 },
      },
      kind: 'site',
      renderer: null,
    });
    expect(validateManifest('site', entries).deployId).toBe(h(canonical));
    expect(validateManifest('site', [...entries].reverse()).deployId).toBe(h(canonical));
    expect(validateManifest('html', entries.slice(0, 1)).deployId).not.toBe(
      validateManifest('site', entries.slice(0, 1)).deployId,
    );
  });

  it('writes a deployment record that the site store parses back', () => {
    const manifest = validateManifest('site', entries);
    const parsed = parseManifest(JSON.parse(deploymentJson(manifest, '2026-11-22T00:00:00.000Z', 'laptop')));
    expect([...parsed.files]).toStrictEqual(manifest.files);
    expect(parsed).toMatchObject({ kind: 'site', renderer: null, deviceId: 'laptop' });
  });
});
