import { ACTIONS, MAX_TOKEN_SECONDS, mintToken } from '../auth/token.js';
import { MAX_BODY_BYTES } from '../deploy.js';
import {
  type Device,
  isSafeTransport,
  loadDevice,
  readSites,
  rememberDeploy,
  resolveOrigin,
  siteKey,
} from './config.js';
import { CliError, type Io } from './io.js';
import { chooseSlug, type Packed, pack, resolveInput } from './pack.js';

export type DeployOptions = {
  input: string;
  slug: string | undefined;
  baseUrl: string | undefined;
  replace: string | undefined;
  force: boolean;
  visibility: 'public' | 'private' | null;
  // false keeps a public site off the home page; null keeps the slug's current setting.
  listed: boolean | null;
};
type Upload = { sha256: string; url: string; headers: Record<string, string> };
type Reply = { status: number; json: Record<string, unknown> };

const UPLOAD_CONCURRENCY = 4;
const PUT_ATTEMPTS = 2;
const PROPOSE = '/_b/api/deploy';
const FINALIZE = '/_b/api/deploy/finalize';

export async function deploy(io: Io, opts: DeployOptions): Promise<void> {
  if (opts.force && opts.replace !== undefined) throw new CliError('pass --replace or --force, not both', 2);
  const origin = resolveOrigin(opts.baseUrl, io.env);
  const input = await resolveInput(opts.input);
  const slug = chooseSlug(opts.slug, input.name);
  io.stdout.write(`slug: ${slug}\n`);
  const packed = await pack(input);
  const device = await loadDevice(io.env);
  const key = siteKey(origin, slug);
  const replace = opts.force ? 'force' : (opts.replace ?? (await readSites(io.env))[key] ?? null);
  const post = poster(io.fetch, origin, device, slug);
  const manifest = { slug, kind: packed.kind, files: packed.files };

  const proposed = await post(PROPOSE, {
    ...manifest,
    tarSha256: packed.tarSha256,
    replace,
    visibility: opts.visibility,
    listed: opts.listed,
  });
  if (proposed.status !== 200) throw apiError(proposed, slug);
  if (proposed.json.unchanged === true) {
    await rememberDeploy(io.env, key, packed.manifest.deployId);
    io.stdout.write(`unchanged\n${urlOf(proposed)}\n`);
    return;
  }
  const uploads = parseUploads(proposed.json.upload, packed);
  await mapLimit(uploads, (upload) => put(io.fetch, upload, packed.blobs.get(upload.sha256)!));

  const finalized = await post(FINALIZE, { ...manifest, ticket: proposed.json.ticket });
  if (finalized.status !== 200) throw apiError(finalized, slug);
  await rememberDeploy(io.env, key, packed.manifest.deployId);
  const bytes = uploads.reduce((sum, u) => sum + packed.blobs.get(u.sha256)!.length, 0);
  const total = packed.files.length;
  io.stdout.write(
    `uploaded ${uploads.length} of ${total} files (${bytes} bytes), ${total - uploads.length} deduped\n${urlOf(finalized)}\n`,
  );
}

function poster(fetchImpl: typeof fetch, origin: string, device: Device, slug: string) {
  return async (path: string, body: Record<string, unknown>): Promise<Reply> => {
    const json = JSON.stringify(body);
    if (Buffer.byteLength(json) > MAX_BODY_BYTES) {
      throw new CliError(
        `the manifest is ${Buffer.byteLength(json)} bytes, over the server's ${MAX_BODY_BYTES}-byte request limit; deploy fewer files`,
      );
    }
    const token = mintToken(
      device.deviceKey,
      { deviceId: device.deviceId, slug, action: ACTIONS.deploy },
      { ttlSeconds: MAX_TOKEN_SECONDS },
    );
    let res: Response;
    try {
      res = await fetchImpl(`${origin}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: json,
      });
    } catch {
      throw new CliError(`could not reach ${origin}`);
    }
    const reply: unknown = await res.json().catch(() => null);
    if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
      throw new CliError(`${origin}${path} answered ${res.status} without a JSON object`);
    }
    return { status: res.status, json: reply as Record<string, unknown> };
  };
}

function apiError({ status, json }: Reply, slug: string): CliError {
  if (status === 409 && typeof json.current === 'string') {
    return new CliError(
      `slug ${slug} is owned by another deploy (current deployId ${json.current}).\n` +
        `To overwrite it, pass --replace ${json.current} (or --force).`,
    );
  }
  const reason =
    typeof json.reason === 'string'
      ? ` (${json.reason}${typeof json.entry === 'string' ? `: ${json.entry}` : ''})`
      : '';
  return new CliError(`deploy failed: ${status} ${String(json.error ?? 'unknown error')}${reason}`);
}

function urlOf({ json }: Reply): string {
  if (typeof json.url !== 'string') throw new CliError('the server did not return the site URL');
  return json.url;
}

function parseUploads(value: unknown, packed: Packed): Upload[] {
  if (!Array.isArray(value)) throw new CliError('the server returned no upload list');
  return value.map((item: unknown): Upload => {
    const { sha256, url, headers } = (item ?? {}) as Record<string, unknown>;
    if (typeof sha256 !== 'string' || !packed.blobs.has(sha256))
      throw new CliError('the server asked for a blob this deploy does not have');
    let parsed: URL | null = null;
    try {
      parsed = typeof url === 'string' ? new URL(url) : null;
    } catch {}
    if (!parsed || !isSafeTransport(parsed)) throw new CliError('the server returned an upload URL that is not https');
    if (
      typeof headers !== 'object' ||
      headers === null ||
      !Object.values(headers).every((v) => typeof v === 'string')
    ) {
      throw new CliError('the server returned malformed upload headers');
    }
    return { sha256, url: parsed.href, headers: headers as Record<string, string> };
  });
}

async function put(fetchImpl: typeof fetch, upload: Upload, bytes: Buffer<ArrayBuffer>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(upload.url, { method: 'PUT', redirect: 'error', headers: upload.headers, body: bytes });
    } catch {
      if (attempt < PUT_ATTEMPTS) continue;
      throw new CliError(`uploading a ${bytes.length}-byte file failed: network error`);
    }
    await res.body?.cancel();
    if (!res.ok) throw new CliError(`uploading a ${bytes.length}-byte file failed with status ${res.status}`);
    return;
  }
}

async function mapLimit<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, items.length) }, worker));
}
