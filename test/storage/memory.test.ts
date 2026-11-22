import { describe, expect, it } from 'vitest';
import { memoryStore } from '../../src/storage/memory.js';

describe('memoryStore conditional writes', () => {
  it('fails If-None-Match: * when the key exists', async () => {
    const store = memoryStore();
    expect(await store.putJson('k', '1', { ifNoneMatch: '*' })).not.toBe('precondition-failed');
    expect(await store.putJson('k', '2', { ifNoneMatch: '*' })).toBe('precondition-failed');
    expect(new TextDecoder().decode(store.read('k'))).toBe('1');
  });

  it('fails If-Match on a stale etag or a missing key, and changes the etag on every write', async () => {
    const store = memoryStore();
    const first = await store.putJson('k', '1');
    if (first === 'precondition-failed') throw new Error('unconditional put failed');
    expect(await store.putJson('missing', '1', { ifMatch: first.etag })).toBe('precondition-failed');
    const second = await store.putJson('k', '2', { ifMatch: first.etag });
    if (second === 'precondition-failed') throw new Error('fresh etag was refused');
    expect(second.etag).not.toBe(first.etag);
    expect(await store.putJson('k', '3', { ifMatch: first.etag })).toBe('precondition-failed');
    await store.copy('k', 'k2');
    expect((await store.head('k2'))?.etag).not.toBe(second.etag);
  });

  it('accepts a presigned upload only with the signed length and content type', () => {
    const store = memoryStore();
    const url = store.presignPut('staging/x', { contentLength: 3, contentType: 'text/plain' });
    expect(store.upload(url, new Uint8Array(4), 'text/plain')).toBe(403);
    expect(store.upload(url, new Uint8Array(3), 'text/html')).toBe(403);
    expect(store.read('staging/x')).toBeUndefined();
    expect(store.upload(url, new Uint8Array(3), 'text/plain')).toBe(200);
    expect(store.read('staging/x')?.length).toBe(3);
  });
});
