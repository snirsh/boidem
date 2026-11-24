import { text } from 'node:stream/consumers';

export type StoredObject = { body: ReadableStream<Uint8Array>; size: number };
export type ObjectSource = { get(key: string): Promise<StoredObject | null> };

export type Condition = { ifMatch: string } | { ifNoneMatch: '*' };
export type ObjectStore = {
  get(key: string): Promise<(StoredObject & { etag: string }) | null>;
  head(key: string): Promise<{ size: number; etag: string } | null>;
  putJson(key: string, json: string, condition?: Condition): Promise<{ etag: string } | 'precondition-failed'>;
  copy(fromKey: string, toKey: string): Promise<void>;
  delete(key: string): Promise<void>;
  // Every key under prefix, in key order.
  list(prefix: string): Promise<string[]>;
  // A PUT URL for key that only accepts a body of exactly this length and content type.
  presignPut(key: string, headers: { contentLength: number; contentType: string }): string;
};

export type SlugRecord = {
  current: string;
  previous: string[];
  visibility: 'public' | 'private';
  // Off the home page while still public. Records written before this field existed are listed.
  listed: boolean;
  createdAt: string;
  lastSeen: string;
};
export type ManifestFile = { sha256: string; contentType: string; size: number };
export type Manifest = {
  files: Map<string, ManifestFile>;
  kind: 'site' | 'html' | 'md';
  renderer: string | null;
  createdAt: string;
  deviceId: string;
};
export type SiteStore = {
  getSlug(slug: string): Promise<SlugRecord | null>;
  getManifest(deployId: string): Promise<Manifest | null>;
  getBlob(sha256: string): Promise<StoredObject | null>;
};

const SLUG_TTL_MS = 30_000;
const SLUG_CACHE_MAX = 1000;
const HEX64 = /^[0-9a-f]{64}$/;
const HEADER_VALUE = /^[\x20-\x7e]+$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const isKind = (v: unknown): v is Manifest['kind'] => v === 'site' || v === 'html' || v === 'md';

// Malformed JSON or records throw here; the site handler answers those with a 500.
export function createSiteStore(source: ObjectSource, { now = Date.now }: { now?: () => number } = {}): SiteStore {
  const slugs = new Map<string, { at: number; record: SlugRecord | null }>();
  const manifests = new Map<string, Manifest>();

  async function readJson<T>(key: string, parse: (value: unknown) => T): Promise<T | null> {
    const object = await source.get(key);
    return object && parse(JSON.parse(await text(object.body)));
  }

  return {
    async getSlug(slug) {
      const hit = slugs.get(slug);
      if (hit && now() - hit.at < SLUG_TTL_MS) return hit.record;
      const record = await readJson(`slugs/${slug}.json`, parseSlugRecord);
      if (slugs.size >= SLUG_CACHE_MAX) slugs.clear();
      slugs.set(slug, { at: now(), record });
      return record;
    },
    async getManifest(deployId) {
      const hit = manifests.get(deployId);
      if (hit) return hit;
      const manifest = await readJson(`deployments/${deployId}.json`, parseManifest);
      if (manifest) manifests.set(deployId, manifest);
      return manifest;
    },
    getBlob: (sha256) => source.get(`blobs/${sha256}`),
  };
}

export function parseSlugRecord(v: unknown): SlugRecord {
  if (
    !isObject(v) ||
    !isHex64(v.current) ||
    !Array.isArray(v.previous) ||
    !v.previous.every(isHex64) ||
    (v.visibility !== 'public' && v.visibility !== 'private') ||
    (v.listed !== undefined && typeof v.listed !== 'boolean') ||
    typeof v.createdAt !== 'string' ||
    typeof v.lastSeen !== 'string'
  ) {
    throw new Error('malformed slug record');
  }
  const { current, previous, visibility, listed = true, createdAt, lastSeen } = v;
  return { current, previous, visibility, listed, createdAt, lastSeen };
}

export function parseManifest(v: unknown): Manifest {
  if (
    !isObject(v) ||
    !isObject(v.files) ||
    !isKind(v.kind) ||
    (v.renderer !== null && typeof v.renderer !== 'string') ||
    typeof v.createdAt !== 'string' ||
    typeof v.deviceId !== 'string'
  ) {
    throw new Error('malformed manifest');
  }
  const files = new Map<string, ManifestFile>();
  for (const [path, f] of Object.entries(v.files)) {
    if (
      !isObject(f) ||
      !isHex64(f.sha256) ||
      typeof f.contentType !== 'string' ||
      !HEADER_VALUE.test(f.contentType) ||
      typeof f.size !== 'number' ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0
    ) {
      throw new Error(`malformed manifest entry ${JSON.stringify(path)}`);
    }
    files.set(path, { sha256: f.sha256, contentType: f.contentType, size: f.size });
  }
  return { files, kind: v.kind, renderer: v.renderer, createdAt: v.createdAt, deviceId: v.deviceId };
}
