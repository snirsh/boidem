import { createServer, type IncomingHttpHeaders, type RequestListener, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SITE_SECURITY } from './fixtures.js';

export type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

// http.request sends path verbatim, so the handler sees the request-target exactly as a client wrote it.
export async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const send = (path: string, method = 'GET'): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: 'p.example' } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });
  const close = () => new Promise((resolve) => server.close(resolve));
  return { send, close };
}

export const security = (headers: IncomingHttpHeaders) =>
  Object.fromEntries([...Object.keys(SITE_SECURITY), 'cache-control'].map((name) => [name, headers[name]]));
export const SANDBOX_NO_STORE = { ...SITE_SECURITY, 'cache-control': 'no-store' };
