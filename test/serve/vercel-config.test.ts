import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_SECURITY } from '../../src/serve/respond.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const config = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')) as {
  framework: unknown;
  buildCommand: string;
  outputDirectory: string;
  headers: unknown;
  rewrites: unknown;
};

describe('vercel.json', () => {
  it('uses no framework preset', () => {
    expect(config.framework).toBeNull();
  });

  it('points the static output away from the repo root', () => {
    expect(typeof config.outputDirectory).toBe('string');
    expect(['', '.', './', '/']).not.toContain(config.outputDirectory);
  });

  it('has an idempotent build command that emits only the reserved placeholder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boidem-build-'));
    try {
      const out = join(dir, config.outputDirectory);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'stale.html'), 'left over');
      execFileSync('sh', ['-c', config.buildCommand], { cwd: dir, stdio: 'ignore' });
      execFileSync('sh', ['-c', config.buildCommand], { cwd: dir, stdio: 'ignore' });
      const files = readdirSync(out, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(out.length + 1));
      expect(files).toStrictEqual(['_b/empty.txt']);
      expect(readFileSync(join(out, '_b/empty.txt'), 'utf8')).toBe('\n');
      for (const file of files) {
        expect(execFileSync('git', ['ls-files', '--', file], { cwd: root, encoding: 'utf8' })).toBe('');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends the app security headers on static files under /_b and adds no other header rule', () => {
    expect(config.headers).toStrictEqual([
      {
        source: '/_b/(.*)',
        headers: Object.entries({ ...APP_SECURITY, 'cache-control': 'no-store' }).map(([key, value]) => ({ key, value })),
      },
    ]);
  });

  it('can publish no tracked file as static output', () => {
    expect(execFileSync('git', ['ls-files', '--', config.outputDirectory], { cwd: root, encoding: 'utf8' })).toBe('');
    expect(spawnSync('git', ['check-ignore', '-q', '--', config.outputDirectory], { cwd: root }).status).toBe(0);
  });

  it('routes /_b/api to the deploy handler, the rest of /_b to the reserved handler, and everything else to the site handler', () => {
    expect(config.rewrites).toStrictEqual([
      { source: '/_b', destination: '/api/reserved' },
      { source: '/_b/api/:path*', destination: '/api/deploy' },
      { source: '/_b/:path*', destination: '/api/reserved' },
      { source: '/', destination: '/api/serve' },
      { source: '/:slug', destination: '/api/serve' },
      { source: '/:slug/:path*', destination: '/api/serve' },
    ]);
  });
});
