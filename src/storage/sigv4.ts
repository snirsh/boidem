import { createHash, createHmac } from 'node:crypto';

type Credentials = {
  region: string;
  service: string;
  date: Date;
  accessKeyId: string;
  secretAccessKey: string;
};
export type SignInput = Credentials & {
  method: string;
  url: string;
  headers: Record<string, string>;
  payloadHash: string;
};
export type PresignInput = Credentials & {
  method: string;
  url: string;
  headers: Record<string, string>;
  expiresSeconds: number;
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

const amzDateOf = (date: Date): string => date.toISOString().replace(/[-:]|\.\d{3}/g, '');
const scopeOf = (input: Credentials): string =>
  `${amzDateOf(input.date).slice(0, 8)}/${input.region}/${input.service}/aws4_request`;

function canonicalHeaders(url: URL, headers: Record<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) out.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '));
  out.set('host', url.host);
  return out;
}

// Returns the hex signature and the SignedHeaders list for a request whose query already holds every signed param.
function signature(
  input: Credentials & { method: string; payloadHash: string },
  url: URL,
  headers: Map<string, string>,
) {
  const names = [...headers.keys()].sort(byCodeUnit);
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
    names.map((name) => `${name}:${headers.get(name)}\n`).join(''),
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const amzDate = amzDateOf(input.date);
  const stringToSign = [ALGORITHM, amzDate, scopeOf(input), sha256Hex(canonical)].join('\n');
  const key = signingKey(input.secretAccessKey, amzDate.slice(0, 8), input.region, input.service);
  return { signedHeaders, signature: hmac(key, stringToSign).toString('hex') };
}

export function sign(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const sent = canonicalHeaders(url, input.headers);
  sent.set('x-amz-content-sha256', input.payloadHash);
  sent.set('x-amz-date', amzDateOf(input.date));
  const { signedHeaders, signature: sig } = signature(input, url, sent);
  sent.delete('host');
  return {
    ...Object.fromEntries(sent),
    authorization: `${ALGORITHM} Credential=${input.accessKeyId}/${scopeOf(input)},SignedHeaders=${signedHeaders},Signature=${sig}`,
  };
}

// Query-string auth. The caller must send exactly `headers` (plus Host) with the request, or the signature fails.
export function presign(input: PresignInput): string {
  const url = new URL(input.url);
  const headers = canonicalHeaders(url, input.headers);
  const signedHeaders = [...headers.keys()].sort(byCodeUnit).join(';');
  url.searchParams.set('X-Amz-Algorithm', ALGORITHM);
  url.searchParams.set('X-Amz-Credential', `${input.accessKeyId}/${scopeOf(input)}`);
  url.searchParams.set('X-Amz-Date', amzDateOf(input.date));
  url.searchParams.set('X-Amz-Expires', String(input.expiresSeconds));
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaders);
  const { signature: sig } = signature({ ...input, payloadHash: 'UNSIGNED-PAYLOAD' }, url, headers);
  url.searchParams.set('X-Amz-Signature', sig);
  return url.toString();
}
