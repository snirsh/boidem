import { createHash, createHmac } from 'node:crypto';

export type SignInput = {
  method: string;
  url: string;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  service: string;
  date: Date;
  accessKeyId: string;
  secretAccessKey: string;
};

const ALGORITHM = 'AWS4-HMAC-SHA256';

const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();
const sha256Hex = (data: string): string => createHash('sha256').update(data).digest('hex');
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const rfc3986 = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signingKey(secretAccessKey: string, day: string, region: string, service: string): Buffer {
  const parts = [day, region, service, 'aws4_request'];
  return parts.reduce<Buffer>((key, part) => hmac(key, part), Buffer.from(`AWS4${secretAccessKey}`));
}

export function sign(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const amzDate = input.date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const sent = new Map<string, string>();
  for (const [name, value] of Object.entries(input.headers)) sent.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '));
  sent.set('x-amz-content-sha256', input.payloadHash);
  sent.set('x-amz-date', amzDate);
  const signed = new Map([...sent, ['host', url.host]]);
  const names = [...signed.keys()].sort(byCodeUnit);
  const signedHeaders = names.join(';');
  const query = [...url.searchParams]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort(([ak, av], [bk, bv]) => byCodeUnit(ak, bk) || byCodeUnit(av, bv))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [
    input.method,
    url.pathname,
    query,
    names.map((name) => `${name}:${signed.get(name)}\n`).join(''),
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonical)].join('\n');
  const signature = hmac(signingKey(input.secretAccessKey, day, input.region, input.service), stringToSign).toString('hex');
  return {
    ...Object.fromEntries(sent),
    authorization: `${ALGORITHM} Credential=${input.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`,
  };
}
