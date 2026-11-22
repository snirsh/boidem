import { rfc3986, sign } from './sigv4.js';
import { createSiteStore, type ObjectSource, type SiteStore } from './store.js';

export type R2Config = { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string };

export function r2Source(config: R2Config, fetchImpl: typeof fetch = fetch): ObjectSource {
  const origin = `https://${config.accountId}.r2.cloudflarestorage.com`;
  return {
    async get(key) {
      const url = `${origin}/${rfc3986(config.bucket)}/${key.split('/').map(rfc3986).join('/')}`;
      const headers = sign({
        method: 'GET',
        url,
        headers: {},
        payloadHash: 'UNSIGNED-PAYLOAD',
        region: 'auto',
        service: 's3',
        date: new Date(),
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      });
      const res = await fetchImpl(url, { headers });
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 404) return null;
        throw new Error(`R2 GET failed with status ${res.status}`);
      }
      const length = res.headers.get('content-length');
      if (!res.body || length === null || !/^\d+$/.test(length)) {
        await res.body?.cancel();
        throw new Error('R2 GET response has no body or Content-Length');
      }
      return { body: res.body, size: Number(length) };
    },
  };
}

export function storeFromEnv(env: Record<string, string | undefined>): SiteStore | null {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const bucket = env.R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  return createSiteStore(r2Source({ accountId, accessKeyId, secretAccessKey, bucket }));
}
