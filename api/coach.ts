/* Monetra — deployment entry for /api/coach (Vercel Functions, web-standard Request/Response)
 * Local development goes through server/vite-plugin.ts (#29). Environment variables live on the hosting platform, not in the repo.
 */
import { handleCoach } from '../server/coach.ts';
import { readConfig } from '../server/config.ts';
import { metaOf } from '../server/guard.ts';

// A public deployment limits free questions unless it says otherwise; locally there is no limit
const env = { LLM_FREE_TURNS: '5', LLM_FREE_SITE_PER_DAY: '100', ...process.env };

async function handle(request: Request): Promise<Response> {
  const body = request.method === 'POST' ? await request.text() : undefined;
  const r = await handleCoach(request.method, body, readConfig(env), undefined, metaOf(request.headers));
  return Response.json(r.body, { status: r.status });
}

export const GET = handle;
export const POST = handle;
