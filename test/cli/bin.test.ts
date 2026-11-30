import { execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, tempDir, writeTree } from './harness.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { bin: Record<string, string> };
const vercel = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')) as { outputDirectory: string };
const bin = join(root, pkg.bin.boidem!);

async function boidem(args: string[], env: Record<string, string> = {}, input?: string) {
  const child = promisify(execFile)(process.execPath, [bin, ...args], {
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  if (input !== undefined) child.child.stdin!.end(input);
  try {
    const { stdout, stderr } = await child;
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  execFileSync('npm', ['run', '--silent', 'build:cli'], { cwd: root, stdio: 'pipe' });
  server = await startServer();
}, 60_000);
afterAll(() => server.close());

describe('the built boidem binary', () => {
  it('lives outside the Vercel static output', () => {
    expect(relative(join(root, vercel.outputDirectory), bin).startsWith('..')).toBe(true);
  });

  it('is an executable node script, so an npm-linked boidem can run it directly', () => {
    expect(readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(() => accessSync(bin, constants.X_OK)).not.toThrow();
  });

  it('prints help listing every command', async () => {
    const { code, stdout } = await boidem(['--help']);
    expect(code).toBe(0);
    for (const name of ['deploy', 'device keygen', 'device add', 'ls', 'rm', 'revive', 'visibility', 'init']) {
      expect(stdout).toMatch(new RegExp(`^  ${name} `, 'm'));
    }
  });

  it.each([['ls'], ['rm', 'x'], ['revive', 'x'], ['visibility', 'x'], ['init'], ['device', 'add']])(
    '%s is a stub that exits non-zero',
    async (...args) => {
      const { code, stderr } = await boidem(args);
      expect(code).toBe(1);
      expect(stderr).toMatch(/^boidem: not yet: /);
    },
  );

  it('runs keygen from piped stdin and then deploys a site end to end', async () => {
    const env = { XDG_CONFIG_HOME: tempDir('bin-cfg'), BOIDEM_URL: server.origin };
    const keygen = await boidem(['device', 'keygen', 'laptop'], env, `${server.masterKey.toString('base64')}\n`);
    expect(keygen.code).toBe(0);
    expect(JSON.parse(keygen.stdout)).toMatchObject({ laptop: { revoked: false } });
    const dir = writeTree(tempDir('bin-site'), { 'index.html': 'built bin', 'style.css': 'p{}' });
    const deployed = await boidem(['deploy', dir, '--slug', 'from-bin', '--public'], env);
    expect(deployed).toStrictEqual({
      code: 0,
      stdout: 'slug: from-bin\nuploaded 2 of 2 files (12 bytes), 0 deduped\nhttps://boidem.snirsh.codes/from-bin/\n',
      stderr: '',
    });
    expect(await server.get('/from-bin/')).toStrictEqual({ status: 200, body: 'built bin' });
    const again = await boidem(['deploy', dir, '--slug', 'from-bin'], env);
    expect(again.stdout).toBe('slug: from-bin\nunchanged\nhttps://boidem.snirsh.codes/from-bin/\n');
  });
});
