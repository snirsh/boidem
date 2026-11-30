import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { deriveDeviceKey } from '../../src/auth/token.js';
import type { Io } from '../../src/cli/io.js';
import { run } from '../../src/cli/main.js';
import { handleDeployRequest } from '../../src/deploy.js';
import { handleSiteRequest } from '../../src/serve/site.js';
import { memoryStore } from '../../src/storage/memory.js';
import { homeHandler } from '../../src/showcase/home.js';
import { createSiteStore, parseSlugRecord, type SlugRecord } from '../../src/storage/store.js';

export type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
export type Result = { code: number; stdout: string; stderr: string };

const DEVICES = {
  laptop: { name: 'Laptop', createdAt: '2026-11-01T00:00:00Z', revoked: false },
  desktop: { name: 'Desktop', createdAt: '2026-11-01T00:00:00Z', revoked: false },
};

export const tempDir = (label: string): string => mkdtempSync(join(tmpdir(), `boidem-${label}-`));

export function writeTree(root: string, files: Record<string, string>): string {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

export function readTree(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [
        join(e.parentPath, e.name).slice(root.length + 1),
        readFileSync(join(e.parentPath, e.name), 'latin1'),
      ]),
  );
}

export async function startServer() {
  const masterKey = randomBytes(32);
  const store = memoryStore({ 'devices.json': JSON.stringify(DEVICES) });
  const seen: Seen[] = [];
  const memoryPresign = store.presignPut.bind(store);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    const url = req.url ?? '/';
    seen.push({ method: req.method ?? '', url, headers: req.headers, body: bytes.toString('latin1') });
    if (url.startsWith('/_presigned?')) {
      const lengthOk = req.headers['content-length'] === String(bytes.length);
      res.statusCode = lengthOk
        ? store.upload(`memory://put${url.slice('/_presigned'.length)}`, bytes, req.headers['content-type'] ?? '')
        : 403;
      res.end();
      return;
    }
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const method = req.method ?? 'GET';
    const init: RequestInit = { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: bytes }) };
    const request = new Request(`http://127.0.0.1${url}`, init);
    const response = url.startsWith('/_b/api/')
      ? await handleDeployRequest(request, url.split('?', 1)[0]!, { masterKey, store })
      : url === '/'
        ? await homeHandler(store)(request)
        : await handleSiteRequest(request, url, createSiteStore(store));
    res.statusCode = response.status;
    for (const [name, value] of response.headers) res.appendHeader(name, value);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store.presignPut = (key, signed) => `${origin}/_presigned${new URL(memoryPresign(key, signed)).search}`;

  return {
    origin,
    store,
    seen,
    deviceKey: (deviceId: string) => deriveDeviceKey(masterKey, deviceId),
    masterKey,
    pointer: (slug: string): SlugRecord | null => {
      const bytes = store.read(`slugs/${slug}.json`);
      return bytes ? parseSlugRecord(JSON.parse(Buffer.from(bytes).toString('utf8'))) : null;
    },
    get: async (path: string) => {
      const res = await fetch(`${origin}${path}`);
      return { status: res.status, body: await res.text() };
    },
    puts: () => seen.filter((s) => s.url.startsWith('/_presigned?')),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export type Outbound = { url: string; headers: Record<string, string>; body: string };

export async function cli(
  argv: string[],
  env: Io['env'],
  { stdin = '', fetchImpl = fetch }: { stdin?: string; fetchImpl?: typeof fetch } = {},
) {
  let stdout = '';
  let stderr = '';
  const outbound: Outbound[] = [];
  const recording: typeof fetch = async (input, init) => {
    const body = init?.body;
    outbound.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body:
        body === undefined || body === null
          ? ''
          : typeof body === 'string'
            ? body
            : Buffer.from(body as Uint8Array).toString('latin1'),
    });
    return fetchImpl(input, init);
  };
  const io: Io = {
    env,
    stdin: Readable.from([stdin]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
    fetch: recording,
  };
  const code = await run(argv, io);
  return { code, stdout, stderr, outbound };
}
