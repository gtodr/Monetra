/* Monetra — the server's two endpoints as one web-standard handler: api/*.ts uses it when deployed, vite-plugin.ts in development */
import { handleCoach } from './coach.ts';
import type { CoachConfig } from './config.ts';
import { connectedKey, handleConnect } from './connect.ts';
import { metaOf } from './guard.ts';

export async function serve(request: Request, config: CoachConfig, socket?: string | null): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/api/connect') return handleConnect(request, config);
  if (pathname !== '/api/coach') return Response.json({ error: { type: 'bad_request', message: 'Not found' } }, { status: 404 });
  const { key, drop } = connectedKey(request, config);
  const body = request.method === 'POST' ? await request.text() : undefined;
  const r = await handleCoach(request.method, body, config, undefined, { ...metaOf(request.headers, socket), ownKey: key });
  return Response.json(r.body, { status: r.status, headers: { 'Cache-Control': 'no-store', ...(drop && { 'Set-Cookie': drop }) } });
}
