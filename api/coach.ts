/* Monetra — deployment entry for /api/coach (Vercel Functions, web-standard Request/Response)
 * Local development goes through server/vite-plugin.ts (#29). Environment variables live on the hosting platform, not in the repo.
 */
import { deployedConfig } from '../server/config.ts';
import { serve } from '../server/http.ts';

const handle = (request: Request) => serve(request, deployedConfig(process.env));

export const GET = handle;
export const POST = handle;
