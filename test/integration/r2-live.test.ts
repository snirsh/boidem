import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { r2Store } from '../../src/storage/r2.js';

// Runs against a real S3-compatible endpoint (R2, MinIO) only when every variable below is set.
const env = process.env;
const endpoint = env.BOIDEM_IT_S3_ENDPOINT;
const accessKeyId = env.BOIDEM_IT_S3_ACCESS_KEY_ID;
const secretAccessKey = env.BOIDEM_IT_S3_SECRET_ACCESS_KEY;
const bucket = env.BOIDEM_IT_S3_BUCKET;
const configured = Boolean(endpoint && accessKeyId && secretAccessKey && bucket);

describe.skipIf(!configured)('R2 client against a live endpoint', () => {
  const store = r2Store({
    accountId: 'integration',
    endpoint: endpoint ?? '',
    accessKeyId: accessKeyId ?? '',
    secretAccessKey: secretAccessKey ?? '',
    bucket: bucket ?? '',
    region: env.BOIDEM_IT_S3_REGION || 'auto',
  });
  const prefix = `boidem-it/${randomUUID()}`;
  const written: string[] = [];
  const key = (name: string): string => {
    written.push(`${prefix}/${name}`);
    return `${prefix}/${name}`;
  };
  afterAll(async () => {
    await Promise.all(written.map((k) => store.delete(k)));
  });

  it('round-trips heads, presigned PUTs, conditional writes, copy, and delete', async () => {
    const blob = key('blob');
    expect(await store.head(blob)).toBeNull();

    const bytes = new TextEncoder().encode('hello, boidem\n');
    const url = store.presignPut(blob, { contentLength: bytes.length, contentType: 'text/plain' });
    const put = await fetch(url, { method: 'PUT', body: bytes, headers: { 'content-type': 'text/plain' } });
    expect(put.status).toBe(200);
    expect((await store.head(blob))?.size).toBe(bytes.length);

    const record = key('record.json');
    const created = await store.putJson(record, '{"v":1}', { ifNoneMatch: '*' });
    expect(created).not.toBe('precondition-failed');
    expect(await store.putJson(record, '{"v":2}', { ifNoneMatch: '*' })).toBe('precondition-failed');
    const current = await store.get(record);
    if (!current || created === 'precondition-failed') throw new Error('record was not created');
    await current.body.cancel();
    const swapped = await store.putJson(record, '{"v":3}', { ifMatch: current.etag });
    expect(swapped).not.toBe('precondition-failed');
    expect(await store.putJson(record, '{"v":4}', { ifMatch: current.etag })).toBe('precondition-failed');

    const copy = key('copy');
    await store.copy(blob, copy);
    const copied = await store.get(copy);
    expect(copied && new Uint8Array(await new Response(copied.body).arrayBuffer())).toStrictEqual(bytes);

    await store.delete(copy);
    expect(await store.head(copy)).toBeNull();
  });
});
