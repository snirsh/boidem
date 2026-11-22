import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { deployDepsFromEnv, handleDeployRequest, SITE_ORIGIN } from '../src/deploy.js';

const deps = deployDepsFromEnv(process.env);

// A Node handler like api/serve: Vercel rewrites keep the original /_b/api/... path in req.url.
export default async function deploy(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i] ?? '', req.rawHeaders[i + 1] ?? '');
  const method = req.method ?? 'GET';
  const body = method === 'GET' || method === 'HEAD' ? null : (Readable.toWeb(req) as ReadableStream<Uint8Array>);
  // The URL is never read for routing or links; the raw path is passed separately and Host is not trusted.
  // Node requires duplex for a stream body; @types/node's RequestInit does not declare it.
  const request = new Request(`${SITE_ORIGIN}/_b/api`, { method, headers, body, duplex: 'half' } as RequestInit);
  try {
    const response = await handleDeployRequest(request, (req.url ?? '/').split('?', 1)[0] ?? '/', deps);
    res.statusCode = response.status;
    for (const [name, value] of response.headers) res.appendHeader(name, value);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(`deploy api: ${err instanceof Error ? err.constructor.name : typeof err}`);
    res.destroy();
  }
}
