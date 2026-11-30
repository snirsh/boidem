import { createHash } from 'node:crypto';
import { presign, rfc3986, sign } from './sigv4.js';
import { createSiteStore, type ObjectStore, type SiteStore } from './store.js';

export type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint?: string;
  region?: string;
};

export const PRESIGN_SECONDS = 600;
const MAX_LIST_PAGES = 100;
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (value: string): string =>
  value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name]!);

// Carries only the operation and status, so logging it never leaks a key, URL, or response body.
export class StoreError extends Error {
  override name = 'StoreError';
  readonly status: number;
  constructor(op: string, status: number) {
    super(`R2 ${op} failed with status ${status}`);
    this.status = status;
  }
}

export function r2Store(config: R2Config, fetchImpl: typeof fetch = fetch): ObjectStore {
  const origin = (config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  const credentials = {
    region: config.region ?? 'auto',
    service: 's3',
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  };
  const path = (key: string): string => `/${rfc3986(config.bucket)}/${key.split('/').map(rfc3986).join('/')}`;

  const send = (method: string, key: string, headers: Record<string, string> = {}, body?: string) =>
    sendTo(method, origin + path(key), headers, body);

  async function sendTo(method: string, url: string, headers: Record<string, string> = {}, body?: string) {
    const payloadHash = body === undefined ? 'UNSIGNED-PAYLOAD' : createHash('sha256').update(body).digest('hex');
    const signed = sign({ ...credentials, method, url, headers, payloadHash, date: new Date() });
    // Without identity, Cloudflare gzips JSON and text and drops Content-Length. Left unsigned so a proxy
    // that rewrites Accept-Encoding cannot break the signature.
    return fetchImpl(url, { method, headers: { ...signed, 'accept-encoding': 'identity' }, body });
  }

  const etagOf = (res: Response): string => res.headers.get('etag') ?? '';
  const sizeOf = (res: Response): number | undefined => {
    const length = res.headers.get('content-length');
    return length !== null && /^\d+$/.test(length) ? Number(length) : undefined;
  };

  return {
    async get(key) {
      const res = await send('GET', key);
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 404) return null;
        throw new StoreError('GET', res.status);
      }
      const size = sizeOf(res);
      if (!res.body || size === undefined) {
        await res.body?.cancel();
        throw new Error('R2 GET response has no body or Content-Length');
      }
      return { body: res.body, size, etag: etagOf(res) };
    },

    async head(key) {
      const res = await send('HEAD', key);
      await res.body?.cancel();
      if (res.status === 404) return null;
      if (!res.ok) throw new StoreError('HEAD', res.status);
      const size = sizeOf(res);
      if (size === undefined) throw new Error('R2 HEAD response has no Content-Length');
      return { size, etag: etagOf(res) };
    },

    async putJson(key, json, condition) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (condition && 'ifMatch' in condition) headers['if-match'] = condition.ifMatch;
      if (condition && 'ifNoneMatch' in condition) headers['if-none-match'] = condition.ifNoneMatch;
      const res = await send('PUT', key, headers, json);
      await res.body?.cancel();
      if (res.status === 412) return 'precondition-failed';
      if (!res.ok) throw new StoreError('PUT', res.status);
      return { etag: etagOf(res) };
    },

    async copy(fromKey, toKey) {
      const res = await send('PUT', toKey, { 'x-amz-copy-source': path(fromKey) });
      // S3 can report a failed copy inside a 200 body.
      if ((await res.text()).includes('<Error>') || !res.ok) throw new StoreError('COPY', res.status);
    },

    async delete(key) {
      const res = await send('DELETE', key);
      await res.body?.cancel();
      if (!res.ok && res.status !== 404) throw new StoreError('DELETE', res.status);
    },

    // ListObjectsV2, a Class A op per page of up to 1,000 keys.
    async list(prefix) {
      const keys: string[] = [];
      let token: string | null = null;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const query = new URLSearchParams({ 'list-type': '2', prefix });
        if (token !== null) query.set('continuation-token', token);
        const res = await sendTo('GET', `${origin}/${rfc3986(config.bucket)}?${query}`);
        const xml = await res.text();
        if (!res.ok || xml.includes('<Error>')) throw new StoreError('LIST', res.status);
        for (const [, key = ''] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unescapeXml(key));
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? unescapeXml(/<NextContinuationToken>([^<]+)</.exec(xml)?.[1] ?? '')
          : null;
        if (!token) return keys;
      }
      throw new Error(`R2 LIST ${prefix} has more than ${MAX_LIST_PAGES} pages`);
    },

    presignPut(key, { contentLength, contentType }) {
      return presign({
        ...credentials,
        method: 'PUT',
        url: origin + path(key),
        headers: { 'content-length': String(contentLength), 'content-type': contentType },
        expiresSeconds: PRESIGN_SECONDS,
        date: new Date(),
      });
    },
  };
}

export function r2ConfigFromEnv(env: Record<string, string | undefined>): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const bucket = env.R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  return { accountId, accessKeyId, secretAccessKey, bucket };
}

export function storeFromEnv(env: Record<string, string | undefined>): SiteStore | null {
  const config = r2ConfigFromEnv(env);
  return config && createSiteStore(r2Store(config));
}
