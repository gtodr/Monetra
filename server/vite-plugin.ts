/* Monetra — serves /api/coach from Vite during local development (both npm run dev and npm run preview)
 * Environment variables are read once at startup: restart the dev server after changing .env.local.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connect, Plugin } from 'vite';
import { ATTACHMENT_LIMITS } from '../shared/attachments.ts';
import { handleCoach } from './coach.ts';
import { readConfig } from './config.ts';
import { metaOf } from './guard.ts';

// Read the request body; stop past the limit and let handleCoach reject it by size
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= ATTACHMENT_LIMITS.bodyBytes + 1) chunks.push(c);
    });
    req.on('end', () => resolve(size > ATTACHMENT_LIMITS.bodyBytes ? 'x'.repeat(ATTACHMENT_LIMITS.bodyBytes + 1) : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function coachApi(env: Record<string, string>): Plugin {
  const config = readConfig(env);
  const handler: Connect.NextHandleFunction = (req, res: ServerResponse) => {
    (async () => {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const header = (name: string) => { const h = req.headers[name]; return (Array.isArray(h) ? h[0] : h) ?? null; };
      const meta = metaOf({ get: header }, req.socket.remoteAddress);
      const r = await handleCoach(req.method ?? 'GET', body, config, undefined, meta);
      res.statusCode = r.status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(r.body));
    })().catch(err => {
      console.error('[coach]', err);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: { type: 'upstream', message: 'Unexpected server error' } }));
    });
  };
  return {
    name: 'coach-api',
    configureServer(server) {
      server.middlewares.use('/api/coach', handler);
      server.config.logger.info(config.replay === 'replay'
        ? `  AI coach: replaying ${config.replayFile} (no model calls)`
        : config.apiKey && config.model
          ? `  AI coach: ${config.model}${config.baseURL ? ` via ${new URL(config.baseURL).host}` : ''}${config.replay === 'record' ? ` — recording to ${config.replayFile}` : ''}`
          : '  AI coach: off (set LLM_API_KEY and LLM_MODEL in .env.local)');
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/coach', handler);
    },
  };
}
