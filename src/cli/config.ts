import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DEVICE_ID } from '../auth/token.js';
import { SITE_ORIGIN } from '../deploy.js';
import { CliError, type Io } from './io.js';

export type Device = { deviceId: string; deviceKey: Buffer };

const DEVICE_KEY_BYTES = 32;
const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const LOCK_ATTEMPTS = 200;
const LOCK_STALE_MS = 10_000;

export function configDir(env: Io['env']): string {
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), '.config'), 'boidem');
}

export function isSafeTransport(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
}

export function resolveOrigin(flag: string | undefined, env: Io['env']): string {
  const raw = flag ?? (env.BOIDEM_URL || SITE_ORIGIN);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`base URL ${JSON.stringify(raw)} is not a URL`);
  }
  if (url.username || url.password) throw new CliError('base URL must not contain credentials');
  if (!isSafeTransport(url)) throw new CliError('base URL must be https (http only for localhost or 127.0.0.1)');
  return url.origin;
}

export async function loadDevice(env: Io['env']): Promise<Device> {
  const { BOIDEM_DEVICE_ID: id, BOIDEM_DEVICE_KEY: key } = env;
  if (id || key) {
    if (!id || !key) throw new CliError('set both BOIDEM_DEVICE_ID and BOIDEM_DEVICE_KEY, or neither');
    return parseDevice(id, key, 'the environment');
  }
  const path = join(configDir(env), 'device.json');
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    throw new CliError(
      'no device credentials: run `boidem device keygen <deviceId>` or set BOIDEM_DEVICE_ID and BOIDEM_DEVICE_KEY',
    );
  }
  try {
    if (((await handle.stat()).mode & 0o077) !== 0) {
      throw new CliError(`${path} is accessible to other users; run: chmod 600 ${path}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await handle.readFile('utf8'));
    } catch {
      // Never the parser's message: it can quote the file, and the file holds the key.
      throw new CliError(`${path} is not valid JSON`);
    }
    const { deviceId, deviceKey } = (parsed ?? {}) as Record<string, unknown>;
    if (typeof deviceId !== 'string' || typeof deviceKey !== 'string') {
      throw new CliError(`${path} needs string deviceId and deviceKey fields`);
    }
    return parseDevice(deviceId, deviceKey, path);
  } finally {
    await handle.close();
  }
}

function parseDevice(deviceId: string, encodedKey: string, source: string): Device {
  if (!DEVICE_ID.test(deviceId)) throw new CliError(`the device id in ${source} is invalid (a-z, 0-9 and -, up to 32)`);
  const deviceKey = Buffer.from(encodedKey, 'base64url');
  if (deviceKey.length !== DEVICE_KEY_BYTES || deviceKey.toString('base64url') !== encodedKey) {
    throw new CliError(`the device key in ${source} is malformed`);
  }
  return { deviceId, deviceKey };
}

export const encodeDeviceKey = (key: Buffer): string => key.toString('base64url');

export async function writePrivateFile(
  path: string,
  contents: string,
  { overwrite }: { overwrite: boolean },
): Promise<void> {
  const dir = join(path, '..');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const temp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  await fs.writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
  try {
    if (overwrite) return await fs.rename(temp, path);
    await fs.link(temp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST')
      throw new CliError(`${path} already exists; pass --force to replace it`);
    throw err;
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export const siteKey = (origin: string, slug: string): string => `${origin}/${slug}`;

export async function readSites(env: Io['env']): Promise<Record<string, string>> {
  const path = join(configDir(env), 'sites.json');
  let raw: string;
  try {
    raw = await fs.readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(`${path} is not valid JSON; delete it to forget earlier deploys`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

export async function rememberDeploy(env: Io['env'], key: string, deployId: string): Promise<void> {
  const dir = configDir(env);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, 'sites.json.lock');
  for (let attempt = 0; ; attempt++) {
    try {
      await (await fs.open(lock, 'wx')).close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const held = await fs.stat(lock).catch(() => null);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await fs.rm(lock, { force: true });
      else if (attempt >= LOCK_ATTEMPTS)
        throw new CliError(`${lock} is held by another boidem; remove it if no deploy is running`);
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    const sites = await readSites(env);
    sites[key] = deployId;
    await writePrivateFile(join(dir, 'sites.json'), `${JSON.stringify(sites, null, 2)}\n`, { overwrite: true });
  } finally {
    await fs.rm(lock, { force: true });
  }
}
