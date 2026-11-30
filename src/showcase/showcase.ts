import { text } from 'node:stream/consumers';
import { errorLabel } from '../log.js';
import { mapLimit } from '../map-limit.js';
import { isSiteSlug } from '../serve/site.js';
import {
  type ManifestFile,
  type ObjectStore,
  type StoredObject,
  parseManifest,
  parseSlugRecord,
  type SlugRecord,
} from '../storage/store.js';
import { DESCRIPTION_MAX, imageUrl, MAX_HEAD_BYTES, parseHead, pickImage, TITLE_MAX } from './card.js';

// A card is derived from one deployment as served under one slug (og:image may name the slug), so it is keyed by both
// and never changes. The index is a cache of the cards of every public, listed slug; the slug records stay the truth.
export type Card = { title: string | null; description: string | null; image: string | null; deployedAt: string };
export type ShowcaseSite = Card & { slug: string };
export type Showcase = { builtAt: string; sites: ShowcaseSite[] };
type IndexState =
  | { kind: 'missing' }
  | { kind: 'unusable'; etag: string }
  | { kind: 'ok'; etag: string; showcase: Showcase };

export const INDEX_KEY = 'index/showcase.json';
export const MEMO_MS = 30_000;
// A rebuild re-reads every slug record, so changes that skip refreshShowcase (a manual edit, a future sweeper) still land.
export const REBUILD_MS = 60 * 60_000;
export const MAX_SITES = 500;
const INDEX_ATTEMPTS = 4;
const REBUILD_ATTEMPTS = 3;
// Far above anything boidem writes (a full index is about 200 KiB), so only a corrupt object hits them.
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const CONCURRENCY = 8;
// Forces the next home read to rebuild. Safe to write unconditionally: the index holds nothing the slugs can't rebuild.
const STALE_INDEX = '{"v":1,"stale":true}';

const cardKey = (slug: string, deployId: string): string => `cards/${slug}/${deployId}.json`;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Called by finalize after the pointer swap. Never throws: a failure here must not fail a deploy, and the home page's
// read side repairs whatever this misses.
export async function updateShowcase(
  store: ObjectStore,
  {
    slug,
    deployId,
    files,
    deployedAt,
  }: { slug: string; deployId: string; files: ReadonlyMap<string, ManifestFile>; deployedAt: string },
): Promise<void> {
  try {
    await writeCard(store, slug, deployId, files, deployedAt);
  } catch (err) {
    console.error(`showcase: card for ${slug}: ${errorLabel(err)}`);
  }
  try {
    await refreshShowcase(store, slug);
  } catch (err) {
    console.error(`showcase: index after ${slug}: ${errorLabel(err)}`);
    await store.putJson(INDEX_KEY, STALE_INDEX).catch(() => console.error('showcase: could not mark the index stale'));
  }
}

// Re-derives one slug's entry in the index. The index is read before the slug record, so the If-Match fails
// whenever another writer got in between, and an older finalize can't overwrite a newer one's entry.
// Every call writes the index, even one that is missing or stale: the new ETag makes any rebuild that started before
// this slug changed lose its conditional write, so it can't publish what it read before the change.
export async function refreshShowcase(store: ObjectStore, slug: string): Promise<void> {
  for (let attempt = 0; attempt < INDEX_ATTEMPTS; attempt++) {
    const index = await readIndex(store);
    // Never create a partial index; mark it for the next home read to build from the slugs.
    if (index.kind !== 'ok') break;
    const record = await readRecord(store, slug);
    const entry = record && (await entryFor(store, slug, record));
    const others = index.showcase.sites.filter((site) => site.slug !== slug);
    const showcase = { builtAt: index.showcase.builtAt, sites: ordered(entry ? [...others, entry] : others) };
    if ((await store.putJson(INDEX_KEY, indexJson(showcase), { ifMatch: index.etag })) !== 'precondition-failed')
      return;
  }
  await store.putJson(INDEX_KEY, STALE_INDEX);
}

// Lists slugs/ and reads each record and card. Records that fail to read are left out, never fatal.
export async function buildShowcase(store: ObjectStore, now: number): Promise<Showcase> {
  const slugs = (await store.list('slugs/'))
    .map((key) => /^slugs\/(.+)\.json$/.exec(key)?.[1])
    .filter((slug): slug is string => slug !== undefined && isSiteSlug(slug));
  const entries = await mapLimit(slugs, CONCURRENCY, async (slug) => {
    try {
      const record = await readRecord(store, slug);
      return record && (await entryFor(store, slug, record));
    } catch (err) {
      console.error(`showcase: leaving out ${slug}: ${errorLabel(err)}`);
      return null;
    }
  });
  return { builtAt: new Date(now).toISOString(), sites: ordered(entries.filter((e): e is ShowcaseSite => e !== null)) };
}

// One cached index read per request. The memo absorbs bursts inside one instance; concurrent misses share one load.
// Returns null only when the store fails and nothing was ever loaded, so the page can say so instead of erroring.
export function showcaseReader(store: ObjectStore, { now = Date.now }: { now?: () => number } = {}) {
  let memo: { at: number; showcase: Showcase } | null = null;
  let inflight: Promise<Showcase | null> | null = null;

  async function load(): Promise<Showcase | null> {
    try {
      const showcase = await readOrRebuild(store, now());
      memo = { at: now(), showcase };
      return showcase;
    } catch (err) {
      console.error(`showcase: ${errorLabel(err)}`);
      return memo?.showcase ?? null;
    }
  }

  return {
    read(): Promise<Showcase | null> {
      if (memo && now() - memo.at < MEMO_MS) return Promise.resolve(memo.showcase);
      return (inflight ??= load().finally(() => {
        inflight = null;
      }));
    },
  };
}

async function readOrRebuild(store: ObjectStore, now: number): Promise<Showcase> {
  for (let attempt = 0; attempt < REBUILD_ATTEMPTS; attempt++) {
    const index = await readIndex(store);
    if (index.kind === 'ok' && now - Date.parse(index.showcase.builtAt) < REBUILD_MS) return index.showcase;
    const showcase = await buildShowcase(store, now);
    // Only a confirmed conditional write proves no finalize changed a site since our reads. A 412, or a failure that
    // may or may not have landed, means the snapshot could show a site that has since gone private: read again.
    const written = await store
      .putJson(
        INDEX_KEY,
        indexJson(showcase),
        index.kind === 'missing' ? { ifNoneMatch: '*' } : { ifMatch: index.etag },
      )
      .catch((err: unknown) => {
        console.error(`showcase: writing the index: ${errorLabel(err)}`);
        return 'unconfirmed' as const;
      });
    if (written !== 'precondition-failed' && written !== 'unconfirmed') return showcase;
  }
  throw new Error('the showcase index kept changing during rebuilds');
}

async function readIndex(store: ObjectStore): Promise<IndexState> {
  const object = await store.get(INDEX_KEY);
  if (!object) return { kind: 'missing' };
  try {
    const showcase = parseIndex(await readJson(object, MAX_INDEX_BYTES));
    return showcase ? { kind: 'ok', etag: object.etag, showcase } : { kind: 'unusable', etag: object.etag };
  } catch (err) {
    console.error(`showcase: unreadable index: ${errorLabel(err)}`);
    return { kind: 'unusable', etag: object.etag };
  }
}

async function readJson(object: StoredObject, maxBytes: number): Promise<unknown> {
  if (object.size > maxBytes) {
    await object.body.cancel();
    throw new Error(`stored object of ${object.size} bytes is over the ${maxBytes}-byte limit`);
  }
  return JSON.parse(await text(object.body));
}

async function readRecord(store: ObjectStore, slug: string): Promise<SlugRecord | null> {
  const object = await store.get(`slugs/${slug}.json`);
  return object && parseSlugRecord(await readJson(object, MAX_RECORD_BYTES));
}

// The single rule for who is on the home page.
async function entryFor(store: ObjectStore, slug: string, record: SlugRecord): Promise<ShowcaseSite | null> {
  if (record.visibility !== 'public' || !record.listed) return null;
  return { slug, ...(await cardFor(store, slug, record.current)) };
}

// The stored card, or one backfilled from the deployment's own blobs for deployments older than cards.
async function cardFor(store: ObjectStore, slug: string, deployId: string): Promise<Card> {
  const stored = await store.get(cardKey(slug, deployId));
  if (stored) return parseCard(await readJson(stored, MAX_RECORD_BYTES), slug);
  const object = await store.get(`deployments/${deployId}.json`);
  if (!object) throw new Error(`deployment ${deployId} is missing`);
  const manifest = parseManifest(await readJson(object, MAX_MANIFEST_BYTES));
  return writeCard(store, slug, deployId, manifest.files, manifest.createdAt);
}

async function writeCard(
  store: ObjectStore,
  slug: string,
  deployId: string,
  files: ReadonlyMap<string, ManifestFile>,
  deployedAt: string,
): Promise<Card> {
  const index = files.get('index.html');
  const head = index
    ? parseHead(await readHead(store, index.sha256))
    : { title: null, description: null, ogImage: null };
  const card: Card = {
    title: head.title,
    description: head.description,
    image: pickImage(slug, files, head.ogImage),
    deployedAt,
  };
  // Derived from immutable inputs, so a 412 means an identical card is already stored. A failed write only costs a
  // re-derive on the next rebuild.
  await store
    .putJson(cardKey(slug, deployId), JSON.stringify({ v: 1, ...card }), { ifNoneMatch: '*' })
    .catch((err: unknown) => {
      console.error(`showcase: storing the card of ${slug}: ${errorLabel(err)}`);
    });
  return card;
}

// At most MAX_HEAD_BYTES of the blob, then the rest of the stream is cancelled.
async function readHead(store: ObjectStore, sha256: string): Promise<string> {
  const blob = await store.get(`blobs/${sha256}`);
  if (!blob) throw new Error(`blob ${sha256} is missing`);
  const reader = blob.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const kept = value.subarray(0, MAX_HEAD_BYTES - size);
      chunks.push(kept);
      size += kept.length;
    }
  } finally {
    await reader.cancel();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const ordered = (sites: ShowcaseSite[]): ShowcaseSite[] =>
  sites
    .sort((a, b) => (a.deployedAt < b.deployedAt ? 1 : a.deployedAt > b.deployedAt ? -1 : a.slug < b.slug ? -1 : 1))
    .slice(0, MAX_SITES);

const indexJson = (showcase: Showcase): string => JSON.stringify({ v: 1, ...showcase });

// The index and cards come back from R2, so they are parsed like any outside input. null means "rebuild me".
function parseIndex(v: unknown): Showcase | null {
  if (!isObject(v) || v.v !== 1) throw new Error('malformed showcase index');
  if (v.stale === true) return null;
  if (
    typeof v.builtAt !== 'string' ||
    Number.isNaN(Date.parse(v.builtAt)) ||
    !Array.isArray(v.sites) ||
    v.sites.length > MAX_SITES
  ) {
    throw new Error('malformed showcase index');
  }
  return {
    builtAt: v.builtAt,
    sites: v.sites.map((site: unknown) => {
      if (!isObject(site) || typeof site.slug !== 'string' || !isSiteSlug(site.slug))
        throw new Error('malformed showcase entry');
      return { slug: site.slug, ...parseCard(site, site.slug) };
    }),
  };
}

function parseCard(v: unknown, slug: string): Card {
  const text = (value: unknown, max: number): value is string | null =>
    value === null || (typeof value === 'string' && [...value].length <= max);
  if (
    !isObject(v) ||
    !text(v.title, TITLE_MAX) ||
    !text(v.description, DESCRIPTION_MAX) ||
    !(v.image === null || (typeof v.image === 'string' && imageUrl(slug, v.image) !== null)) ||
    typeof v.deployedAt !== 'string'
  ) {
    throw new Error('malformed card');
  }
  return { title: v.title, description: v.description, image: v.image, deployedAt: v.deployedAt };
}
