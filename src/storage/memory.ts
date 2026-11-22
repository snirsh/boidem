import type { Condition, ObjectStore } from './store.js';

type Entry = { bytes: Uint8Array; etag: string; contentType: string };
export type MemoryStore = ObjectStore & {
  readonly calls: string[];
  // Runs before each putJson commits, so a test can interleave a concurrent writer.
  beforePut: ((key: string) => Promise<void> | void) | undefined;
  // Plays the client's PUT to a presigned URL. Returns R2's status: 403 when length or type differ from the signature.
  upload(url: string, bytes: Uint8Array, contentType: string): number;
  read(key: string): Uint8Array | undefined;
  keys(): string[];
};

const encoder = new TextEncoder();
const PRESIGN_SCHEME = 'memory:';

export function memoryStore(seed: Record<string, string | Uint8Array> = {}): MemoryStore {
  const objects = new Map<string, Entry>();
  let version = 0;
  const write = (key: string, bytes: Uint8Array, contentType: string): string => {
    const etag = `"${++version}"`;
    objects.set(key, { bytes, etag, contentType });
    return etag;
  };
  for (const [key, value] of Object.entries(seed)) {
    write(key, typeof value === 'string' ? encoder.encode(value) : value, 'application/octet-stream');
  }
  const blocked = (key: string, condition: Condition | undefined): boolean => {
    const existing = objects.get(key);
    if (!condition) return false;
    if ('ifNoneMatch' in condition) return existing !== undefined;
    return existing?.etag !== condition.ifMatch;
  };

  const store: MemoryStore = {
    calls: [],
    beforePut: undefined,

    async get(key) {
      store.calls.push(`get ${key}`);
      const entry = objects.get(key);
      if (!entry) return null;
      const { bytes, etag } = entry;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return { body, size: bytes.length, etag };
    },

    async head(key) {
      store.calls.push(`head ${key}`);
      const entry = objects.get(key);
      return entry ? { size: entry.bytes.length, etag: entry.etag } : null;
    },

    async putJson(key, json, condition) {
      store.calls.push(`put ${key}`);
      await store.beforePut?.(key);
      if (blocked(key, condition)) return 'precondition-failed';
      return { etag: write(key, encoder.encode(json), 'application/json') };
    },

    async copy(fromKey, toKey) {
      store.calls.push(`copy ${fromKey} ${toKey}`);
      const entry = objects.get(fromKey);
      if (!entry) throw new Error(`copy source ${fromKey} is missing`);
      write(toKey, entry.bytes, entry.contentType);
    },

    async delete(key) {
      store.calls.push(`delete ${key}`);
      objects.delete(key);
    },

    async list(prefix) {
      store.calls.push(`list ${prefix}`);
      return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    },

    presignPut(key, { contentLength, contentType }) {
      store.calls.push(`presign ${key}`);
      const params = new URLSearchParams({ key, length: String(contentLength), type: contentType });
      return `${PRESIGN_SCHEME}//put?${params}`;
    },

    upload(url, bytes, contentType) {
      const parsed = new URL(url);
      const key = parsed.searchParams.get('key');
      if (parsed.protocol !== PRESIGN_SCHEME || key === null) return 403;
      if (parsed.searchParams.get('length') !== String(bytes.length)) return 403;
      if (parsed.searchParams.get('type') !== contentType) return 403;
      write(key, bytes, contentType);
      return 200;
    },

    read: (key) => objects.get(key)?.bytes,
    keys: () => [...objects.keys()].sort(),
  };
  return store;
}
