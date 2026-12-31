/* Monetra — serves /api/coach and /api/connect from Vite during local development (both npm run dev and npm run preview)
 * Environment variables are read once at startup: restart the dev server after changing .env.local.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connect, Plugin } from 'vite';
import { ATTACHMENT_LIMITS } from '../shared/attachments.ts';
import { readConfig } from './config.ts';
import { serve } from './http.ts';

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

/** The headers Vercel adds when deployed. The preview server sends them too, so the policy is tried on the real build;
 * the dev server doesn't, since Vite injects inline styles there */
export function securityHeaders(): { key: string; value: string }[] {
  return JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).headers[0].headers;
}

export function coachApi(env: Record<string, string>): Plugin {
  const config = readConfig(env);
  const handler: Connect.NextHandleFunction = (req, res: ServerResponse) => {
    (async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v != null && !k.startsWith(':')) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      const url = `http://${req.headers.host ?? 'localhost'}${req.originalUrl ?? req.url}`;
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const r = await serve(new Request(url, { method: req.method, headers, body }), config, req.socket.remoteAddress);
      res.statusCode = r.status;
      r.headers.forEach((v, k) => { if (k !== 'set-cookie') res.setHeader(k, v); });
      if (r.headers.getSetCookie().length) res.setHeader('Set-Cookie', r.headers.getSetCookie());
      res.end(Buffer.from(await r.arrayBuffer()));
    })().catch(err => {
      console.error('[coach]', err);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: { type: 'upstream', message: 'Unexpected server error' } }));
    });
  };
  return {
    name: 'coach-api',
    configureServer(server) {
      server.middlewares.use('/api', handler);
      server.config.logger.info(config.replay === 'replay'
        ? `  AI coach: replaying ${config.replayFile} (no model calls)`
        : config.apiKey && config.model
          ? `  AI coach: ${config.model}${config.baseURL ? ` via ${new URL(config.baseURL).host}` : ''}${config.replay === 'record' ? ` — recording to ${config.replayFile}` : ''}`
          : '  AI coach: off (set LLM_API_KEY and LLM_MODEL in .env.local)');
    },
    configurePreviewServer(server) {
      const headers = securityHeaders();
      server.middlewares.use((_req, res, next) => { for (const h of headers) res.setHeader(h.key, h.value); next(); });
      server.middlewares.use('/api', handler);
    },
  };
}
