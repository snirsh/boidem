import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const config = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')) as {
  framework: unknown;
  buildCommand: string;
  outputDirectory: string;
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

  it('has a build command that creates the output directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boidem-build-'));
    try {
      execSync(config.buildCommand, { cwd: dir, stdio: 'ignore' });
      expect(statSync(join(dir, config.outputDirectory)).isDirectory()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('can publish no tracked file as static output', () => {
    expect(execFileSync('git', ['ls-files', '--', config.outputDirectory], { cwd: root, encoding: 'utf8' })).toBe('');
    expect(spawnSync('git', ['check-ignore', '-q', '--', config.outputDirectory], { cwd: root }).status).toBe(0);
  });

  it('routes /_b to the reserved handler and everything else to the site handler', () => {
    expect(config.rewrites).toStrictEqual([
      { source: '/_b', destination: '/api/reserved' },
      { source: '/_b/:path*', destination: '/api/reserved' },
      { source: '/', destination: '/api/serve' },
      { source: '/:slug', destination: '/api/serve' },
      { source: '/:slug/:path*', destination: '/api/serve' },
    ]);
  });
});
