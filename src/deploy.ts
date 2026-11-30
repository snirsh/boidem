import { createHash, createHmac } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { ACTIONS, type Action, parseMasterKey, seal, unseal, verifyToken } from './auth/token.js';
import { type Blob, type DeployKind, type DeployManifest, deploymentJson, validateManifest } from './manifest.js';
import { errorLabel } from './log.js';
import { mapLimit } from './map-limit.js';
import { Rejection } from './rules.js';
import { appJson } from './serve/respond.js';
import { isSiteSlug, SITE_ORIGIN } from './serve/site.js';
import { updateShowcase } from './showcase/showcase.js';
import { r2ConfigFromEnv, r2Store } from './storage/r2.js';
import { type ObjectStore, parseSlugRecord, type SlugRecord } from './storage/store.js';

export type DeployDeps = { masterKey: Buffer; store: ObjectStore; now?: () => number };
type Visibility = SlugRecord['visibility'];
type Replace = string | 'force';
type Ticket = {
  v: 1;
  typ: 'ticket';
  slug: string;
  deployId: string;
  deviceId: string;
  // Bit i is set when manifest.blobs[i] was missing at propose time.
  missingBitmap: string;
  visibility: Visibility | null;
  // Absent from tickets sealed before the field existed; both mean keep the slug's current setting.
  listed?: boolean | null;
  replace: Replace | null;
  exp: number;
};
type Ctx = {
  deps: DeployDeps;
  store: ObjectStore;
  now: number;
  slug: string;
  deviceId: string;
  body: Record<string, unknown>;
};

export { SITE_ORIGIN };
export const MAX_BODY_BYTES = 1024 * 1024;
export const DAILY_DEPLOY_LIMIT = 200;
export const STORAGE_LIMIT_BYTES = 5 * 1024 ** 3;
const TICKET_SECONDS = 600;
const STORE_CONCURRENCY = 8;
const STATS_ATTEMPTS = 4;
const POINTER_ATTEMPTS = 2;
const HEX64 = /^[0-9a-f]{64}$/;
const JSON_TYPE = /^application\/json\s*(;\s*charset=utf-8\s*)?$/i;
const TOTAL_STATS_KEY = 'stats/total.json';

const ROUTES = new Map<string, { handle: (ctx: Ctx) => Promise<Response>; action: Action }>([
  ['/_b/api/deploy', { handle: propose, action: ACTIONS.deploy }],
  ['/_b/api/deploy/finalize', { handle: finalize, action: ACTIONS.deploy }],
]);

class HttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.error));
    this.status = status;
    this.body = body;
  }
}
function fail(status: number, error: string, extra: Record<string, unknown> = {}): never {
  throw new HttpError(status, { error, ...extra });
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const siteUrl = (slug: string): string => `${SITE_ORIGIN}/${slug}/`;
const slugKey = (slug: string): string => `slugs/${slug}.json`;
const blobKey = (sha256: string): string => `blobs/${sha256}`;
// Uploads land here, not in blobs/, so blobs/ only ever holds bytes finalize has re-hashed. Costs one extra
// Class A copy per new blob.
const stagingKey = (deployId: string, sha256: string): string => `staging/${deployId}/${sha256}`;
const ticketKey = (masterKey: Buffer): Buffer => createHmac('sha256', masterKey).update('boidem-ticket-v1').digest();

export function deployDepsFromEnv(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): DeployDeps | null {
  const masterKey = parseMasterKey(env.UPLOAD_HMAC_KEY);
  const r2 = r2ConfigFromEnv(env);
  return masterKey && r2 ? { masterKey, store: r2Store(r2, fetchImpl) } : null;
}

// pathname is the raw request path. Nothing touches the store before the token checks out.
export async function handleDeployRequest(
  request: Request,
  pathname: string,
  deps: DeployDeps | null,
): Promise<Response> {
  let step = 'request';
  try {
    if (!deps) fail(503, 'not configured');
    if (request.method !== 'POST') return appJson(405, { error: 'method not allowed' }, { allow: 'POST' });
    if (request.headers.has('origin')) fail(403, 'forbidden');
    const route = ROUTES.get(pathname);
    if (!route) fail(404, 'not found');
    if (!JSON_TYPE.test(request.headers.get('content-type') ?? '')) fail(415, 'content-type must be application/json');
    const body = await readJsonBody(request);
    const slug = body.slug;
    if (typeof slug !== 'string' || !isSiteSlug(slug)) fail(400, 'invalid slug');
    const now = (deps.now ?? Date.now)();
    step = 'authorize';
    const deviceId = await authorize(request, deps, slug, route.action, now);
    step = route.handle.name;
    return await route.handle({ deps, store: deps.store, now, slug, deviceId, body });
  } catch (err) {
    if (err instanceof HttpError) return appJson(err.status, err.body);
    console.error(`deploy api: ${step}: ${errorLabel(err)}`);
    return appJson(500, { error: 'internal error' });
  }
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) fail(413, 'body too large');
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) fail(413, 'body too large');
      chunks.push(chunk);
    }
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'body is not valid JSON');
  }
  if (!isObject(body)) fail(400, 'body must be a JSON object');
  return body;
}

async function authorize(
  request: Request,
  deps: DeployDeps,
  slug: string,
  action: Action,
  now: number,
): Promise<string> {
  const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  const deviceId = token && verifyToken(token, deps.masterKey, { slug, action }, now);
  if (!deviceId) fail(401, 'unauthorized');
  const object = await deps.store.get('devices.json');
  if (!object) fail(401, 'unauthorized');
  let devices: unknown;
  try {
    devices = JSON.parse(await text(object.body));
  } catch {
    console.error('deploy api: devices.json is not valid JSON');
    fail(401, 'unauthorized');
  }
  const device = isObject(devices) && Object.hasOwn(devices, deviceId) ? devices[deviceId] : undefined;
  if (!isObject(device) || device.revoked !== false) fail(401, 'unauthorized');
  return deviceId;
}

function parseKind(kind: unknown): DeployKind {
  if (kind === 'md') fail(400, 'md deploys are not supported yet');
  if (kind !== 'site' && kind !== 'html') fail(400, 'kind must be site or html');
  return kind;
}

function parseManifestBody(body: Record<string, unknown>): DeployManifest {
  const kind = parseKind(body.kind);
  try {
    return validateManifest(kind, body.files);
  } catch (err) {
    if (err instanceof Rejection) fail(400, 'invalid manifest', { reason: err.reason, entry: err.entry ?? null });
    throw err;
  }
}

async function propose({ deps, store, now, slug, deviceId, body }: Ctx): Promise<Response> {
  const { tarSha256, replace = null, visibility = null, listed = null } = body;
  if (typeof tarSha256 !== 'string' || !HEX64.test(tarSha256))
    fail(400, 'tarSha256 must be 64 lowercase hex characters');
  if (replace !== null && replace !== 'force' && !(typeof replace === 'string' && HEX64.test(replace))) {
    fail(400, 'replace must be a deployId or "force"');
  }
  if (visibility !== null && visibility !== 'public' && visibility !== 'private')
    fail(400, 'visibility must be public or private');
  if (listed !== null && typeof listed !== 'boolean') fail(400, 'listed must be a boolean');
  const manifest = parseManifestBody(body);
  const { deployId } = manifest;

  const current = await readSlug(store, slug);
  if (current?.record.current === deployId && hasSettings(current.record, { visibility, listed })) {
    return appJson(200, { deployId, url: siteUrl(slug), unchanged: true });
  }
  guardReplace(current?.record ?? null, replace);
  const day = await readCounters(store, dayStatsKey(now));
  if ((day.deploys ?? 0) >= DAILY_DEPLOY_LIMIT) fail(429, 'daily deploy limit reached');

  const heads = await mapLimit(manifest.blobs, STORE_CONCURRENCY, (blob) => store.head(blobKey(blob.sha256)));
  const missing = manifest.blobs.filter((_, i) => heads[i] === null);
  const total = await readCounters(store, TOTAL_STATS_KEY);
  const adding = missing.reduce((sum, blob) => sum + blob.size, 0);
  if ((total.bytes ?? 0) + adding > STORAGE_LIMIT_BYTES) fail(429, 'storage limit reached');

  const upload = missing.map(({ sha256, size, contentType }) => ({
    sha256,
    url: store.presignPut(stagingKey(deployId, sha256), { contentLength: size, contentType }),
    headers: { 'content-type': contentType, 'content-length': String(size) },
  }));
  const ticket: Ticket = {
    v: 1,
    typ: 'ticket',
    slug,
    deployId,
    deviceId,
    missingBitmap: encodeBitmap(manifest.blobs, new Set(missing)),
    visibility,
    listed,
    replace,
    exp: Math.floor(now / 1000) + TICKET_SECONDS,
  };
  return appJson(200, { deployId, upload, ticket: seal(ticketKey(deps.masterKey), ticket) });
}

async function finalize({ deps, store, now, slug, deviceId, body }: Ctx): Promise<Response> {
  const manifest = parseManifestBody(body);
  const ticket = openTicket(deps.masterKey, body.ticket, now);
  if (!ticket || ticket.slug !== slug || ticket.deviceId !== deviceId || ticket.deployId !== manifest.deployId) {
    fail(400, 'invalid ticket');
  }
  const { deployId } = manifest;
  const missing = decodeBitmap(manifest.blobs, ticket.missingBitmap);

  const results = await mapLimit(manifest.blobs, STORE_CONCURRENCY, (blob) =>
    verifyBlob(store, deployId, blob, missing.has(blob)),
  );
  for (const r of results) if (r.kind === 'failed') fail(r.status, r.error, { sha256: r.sha256 });
  const bytesAdded = results.reduce((sum, r) => sum + (r.kind === 'ok' ? r.added : 0), 0);

  const nowIso = new Date(now).toISOString();
  // Immutable and content-addressed: a 412 means an identical deployment is already stored.
  await store.putJson(`deployments/${deployId}.json`, deploymentJson(manifest, nowIso, deviceId), { ifNoneMatch: '*' });
  await recordUsage(store, now, bytesAdded);
  await swapPointer(store, slug, deployId, ticket, nowIso);
  await updateShowcase(store, { slug, deployId, files: new Map(manifest.files), deployedAt: nowIso });
  return appJson(200, { deployId, url: siteUrl(slug) });
}

type Verified = { kind: 'ok'; added: number } | { kind: 'failed'; status: number; error: string; sha256: string };

async function verifyBlob(store: ObjectStore, deployId: string, blob: Blob, wasMissing: boolean): Promise<Verified> {
  const failed = (status: number, error: string): Verified => ({ kind: 'failed', status, error, sha256: blob.sha256 });
  if (wasMissing) {
    const key = stagingKey(deployId, blob.sha256);
    const staged = await store.get(key);
    if (staged) {
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of staged.body) {
        hash.update(chunk);
        size += chunk.length;
      }
      if (size !== blob.size || hash.digest('hex') !== blob.sha256) {
        await store.delete(key);
        return failed(422, 'uploaded bytes do not match the manifest');
      }
      await store.copy(key, blobKey(blob.sha256));
      await store.delete(key);
      return { kind: 'ok', added: blob.size };
    }
    // Falls through: a retried finalize, or another deploy, may already have moved this blob into place.
  }
  const head = await store.head(blobKey(blob.sha256));
  if (!head) return failed(409, 'blob was not uploaded');
  if (head.size !== blob.size) return failed(422, 'stored blob size does not match the manifest');
  return { kind: 'ok', added: 0 };
}

function guardReplace(record: SlugRecord | null, replace: Replace | null): void {
  if (record && replace !== 'force' && replace !== record.current) {
    fail(409, 'slug is taken; pass replace with its current deployId', { current: record.current });
  }
}

// One re-read on a lost race, then the replace guard decides against the new current. Never overwrites blindly.
async function swapPointer(
  store: ObjectStore,
  slug: string,
  deployId: string,
  ticket: Ticket,
  nowIso: string,
): Promise<void> {
  for (let attempt = 0; attempt < POINTER_ATTEMPTS; attempt++) {
    const current = await readSlug(store, slug);
    if (current?.record.current === deployId && hasSettings(current.record, ticket)) return;
    guardReplace(current?.record ?? null, ticket.replace);
    const previous = current ? [current.record.current, ...current.record.previous] : [];
    const record: SlugRecord = {
      current: deployId,
      previous: previous.filter((id) => id !== deployId).slice(0, 2),
      visibility: ticket.visibility ?? current?.record.visibility ?? 'private',
      listed: ticket.listed ?? current?.record.listed ?? true,
      createdAt: current?.record.createdAt ?? nowIso,
      lastSeen: nowIso,
    };
    const condition = current ? { ifMatch: current.etag } : ({ ifNoneMatch: '*' } as const);
    if ((await store.putJson(slugKey(slug), JSON.stringify(record), condition)) !== 'precondition-failed') return;
  }
  fail(409, 'slug changed during the deploy; propose again');
}

// Whether the record already has every setting the deploy asks for. Same bytes with a new setting is still a deploy.
function hasSettings(record: SlugRecord, wanted: { visibility: Visibility | null; listed?: boolean | null }): boolean {
  return (
    (wanted.visibility ?? record.visibility) === record.visibility && (wanted.listed ?? record.listed) === record.listed
  );
}

async function readSlug(store: ObjectStore, slug: string): Promise<{ record: SlugRecord; etag: string } | null> {
  const object = await store.get(slugKey(slug));
  return object && { record: parseSlugRecord(JSON.parse(await text(object.body))), etag: object.etag };
}

const dayStatsKey = (now: number): string => `stats/${new Date(now).toISOString().slice(0, 10)}.json`;

async function readCounters(store: ObjectStore, key: string): Promise<Record<string, number>> {
  return (await readCountersWithEtag(store, key)).counters;
}

async function readCountersWithEtag(store: ObjectStore, key: string) {
  const object = await store.get(key);
  if (!object) return { counters: {}, etag: null };
  const value: unknown = JSON.parse(await text(object.body));
  if (!isObject(value) || !Object.values(value).every(Number.isSafeInteger)) throw new Error(`malformed ${key}`);
  return { counters: value as Record<string, number>, etag: object.etag };
}

// Storage is counted as soon as blobs are in place, since it stays used whether or not the pointer moves.
async function recordUsage(store: ObjectStore, now: number, bytesAdded: number): Promise<void> {
  if (bytesAdded > 0) await bump(store, TOTAL_STATS_KEY, (c) => ({ bytes: (c.bytes ?? 0) + bytesAdded }));
  await bump(store, dayStatsKey(now), (c) => {
    if ((c.deploys ?? 0) >= DAILY_DEPLOY_LIMIT) fail(429, 'daily deploy limit reached');
    return { deploys: (c.deploys ?? 0) + 1, bytesAdded: (c.bytesAdded ?? 0) + bytesAdded };
  });
}

async function bump(store: ObjectStore, key: string, update: (c: Record<string, number>) => Record<string, number>) {
  for (let attempt = 0; attempt < STATS_ATTEMPTS; attempt++) {
    const { counters, etag } = await readCountersWithEtag(store, key);
    const condition = etag === null ? ({ ifNoneMatch: '*' } as const) : { ifMatch: etag };
    if ((await store.putJson(key, JSON.stringify(update(counters)), condition)) !== 'precondition-failed') return;
  }
  throw new Error(`${key} kept changing under concurrent writes`);
}

// One bit per blob keeps a 10,000-entry ticket inside the body cap.
function encodeBitmap(blobs: Blob[], set: Set<Blob>): string {
  const bits = Buffer.alloc(Math.ceil(blobs.length / 8));
  blobs.forEach((blob, i) => {
    if (set.has(blob)) bits[i >> 3]! |= 1 << (i & 7);
  });
  return bits.toString('base64url');
}

function decodeBitmap(blobs: Blob[], encoded: string): Set<Blob> {
  const bits = Buffer.from(encoded, 'base64url');
  return new Set(blobs.filter((_, i) => ((bits[i >> 3] ?? 0) >> (i & 7)) & 1));
}

function openTicket(masterKey: Buffer, sealed: unknown, now: number): Ticket | null {
  if (typeof sealed !== 'string') return null;
  const t = unseal(sealed, () => ticketKey(masterKey));
  if (
    !isObject(t) ||
    t.v !== 1 ||
    t.typ !== 'ticket' ||
    typeof t.slug !== 'string' ||
    typeof t.deployId !== 'string' ||
    typeof t.deviceId !== 'string' ||
    typeof t.missingBitmap !== 'string' ||
    !Number.isSafeInteger(t.exp) ||
    (t.exp as number) <= Math.floor(now / 1000)
  ) {
    return null;
  }
  return t as Ticket;
}
