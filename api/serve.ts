import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { handleSiteRequest } from '../src/serve/site.js';
import { storeFromEnv } from '../src/storage/r2.js';

const store = storeFromEnv(process.env);

// A Node handler, not web exports: @vercel/node builds web Requests with new URL(req.url), which resolves
// /s/../x to /x before we could reject it. Vercel rewrites keep the original URL in req.url, not /api/serve.
export default async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = req.url ?? '/';
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2)
    headers.append(req.rawHeaders[i] ?? '', req.rawHeaders[i + 1] ?? '');
  const url = URL.parse(target, `https://${req.headers.host}`) ?? 'https://localhost/';
  try {
    const response = await handleSiteRequest(new Request(url, { method: req.method, headers }), target, store);
    res.statusCode = response.status;
    for (const [name, value] of response.headers) res.appendHeader(name, value);
    if (!response.body || req.method === 'HEAD') {
      await response.body?.cancel();
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), res);
  } catch (err) {
    console.error(err);
    res.destroy();
  }
}
