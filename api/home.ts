import type { IncomingMessage, ServerResponse } from 'node:http';
import { homeHandler } from '../src/showcase/home.js';
import { r2ConfigFromEnv, r2Store } from '../src/storage/r2.js';

const config = r2ConfigFromEnv(process.env);
const handle = homeHandler(config && r2Store(config));

export default async function home(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const pathname = (req.url ?? '/').split('?', 1)[0] ?? '/';
    const response = await handle(
      new Request('https://boidem.snirsh.codes/', { method: req.method ?? 'GET' }),
      pathname,
    );
    res.statusCode = response.status;
    for (const [name, value] of response.headers) res.appendHeader(name, value);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.destroy();
  }
}
