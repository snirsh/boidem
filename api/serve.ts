import { handleSiteRequest } from '../src/serve/site.js';
import { storeFromEnv } from '../src/storage/r2.js';

const store = storeFromEnv(process.env);
// Vercel rewrites keep the original URL. A request.url of /api/serve would parse as the reserved slug `api` and 404.
const handle = (r: Request) => handleSiteRequest(r, store);

export { handle as DELETE, handle as GET, handle as HEAD, handle as OPTIONS, handle as PATCH, handle as POST, handle as PUT };
