/* Monetra — /api/connect: visitors connect their own OpenRouter account (OAuth with PKCE) instead of pasting a key (ARCHITECTURE 3.11)
 * POST starts (answers the address to go to), GET is where OpenRouter sends the visitor back, DELETE disconnects.
 * The key lives only in the visitor's cookie, encrypted with a secret the server holds: page scripts can't read it, and the
 * server stores nothing. The two cookies are encrypted for different purposes, so one can't stand in for the other.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { CoachConfig } from './config.ts';

/** The provider behind a connected account. Fixed here, so a request can't choose the host or model */
export const OPENROUTER = { baseURL: 'https://openrouter.ai/api', model: 'deepseek/deepseek-v4.1-flash' };
const AUTH_URL = 'https://openrouter.ai/auth', EXCHANGE_URL = 'https://openrouter.ai/api/v1/auth/keys';
const SPENDING_LIMIT = '5';   // US dollars, suggested on OpenRouter's page; the visitor can change it
const EXCHANGE_TIMEOUT_MS = 10_000;

type Purpose = 'flow' | 'key';
const MINUTE = 60_000, LIFETIME: Record<Purpose, number> = { flow: 10 * MINUTE, key: 7 * 24 * 60 * MINUTE };   // the key's own expiry is the same

const cipherKey = (secret: string) => Buffer.from(hkdfSync('sha256', secret, '', 'monetra cookie', 32));

function seal(secret: string, purpose: Purpose, value: string): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', cipherKey(secret), iv).setAAD(Buffer.from(purpose));
  const text = Buffer.concat([c.update(JSON.stringify({ value, until: Date.now() + LIFETIME[purpose] }), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), text]).toString('base64url');
}
function unseal(secret: string, purpose: Purpose, sealed: string): string | null {
  try {
    const b = Buffer.from(sealed, 'base64url');
    const d = createDecipheriv('aes-256-gcm', cipherKey(secret), b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(purpose)).setAuthTag(b.subarray(12, 28));
    const { value, until } = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
    return typeof value === 'string' && until > Date.now() ? value : null;
  } catch { return null; }   // changed, for another purpose, or from another secret
}

/** __Host- ties the cookie to this exact host; browsers accept it only over https */
const cookieName = (url: URL, purpose: Purpose) => `${url.protocol === 'https:' ? '__Host-' : ''}monetra-${purpose}`;
function cookie(url: URL, purpose: Purpose, value: string | null): string {
  return [
    `${cookieName(url, purpose)}=${value ?? ''}`, 'Path=/', 'HttpOnly',
    ...(url.protocol === 'https:' ? ['Secure'] : []),
    // Coming back from OpenRouter is a cross-site navigation, which Strict cookies aren't sent with
    `SameSite=${purpose === 'flow' ? 'Lax' : 'Strict'}`,
    ...(value === null ? ['Max-Age=0'] : purpose === 'flow' ? [`Max-Age=${LIFETIME.flow / 1000}`] : []),
  ].join('; ');
}
function readCookie(request: Request, purpose: Purpose): string | null {
  const name = `${cookieName(new URL(request.url), purpose)}=`;
  return request.headers.get('cookie')?.split(/;\s*/).find(c => c.startsWith(name))?.slice(name.length) || null;
}

/** The visitor's connected key, if any; `drop` is the header that removes a cookie that no longer works */
export function connectedKey(request: Request, c: CoachConfig): { key: string | null; drop?: string } {
  const sealed = readCookie(request, 'key');
  if (!sealed) return { key: null };
  const key = c.secret ? unseal(c.secret, 'key', sealed) : null;
  return key ? { key } : { key: null, drop: cookie(new URL(request.url), 'key', null) };
}

/** Another site must not be able to start or end a connection. Browsers always send one of these headers with POST and DELETE */
function sameSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site'), origin = request.headers.get('origin');
  return (!site || site === 'same-origin') && (!origin || origin === new URL(request.url).origin);
}

const error = (status: number, message: string) => Response.json({ error: { type: 'bad_request', message } }, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleConnect(request: Request, c: CoachConfig): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'GET') return comeBack(request, url, c);
  if (request.method !== 'POST' && request.method !== 'DELETE') return error(405, 'Use GET, POST or DELETE');
  if (!sameSite(request)) return error(403, 'Requests from other sites are refused');
  if (request.method === 'DELETE') return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(url, 'key', null), 'Cache-Control': 'no-store' } });
  if (!c.secret) return error(503, 'Set COACH_SECRET or LLM_API_KEY to let visitors connect OpenRouter');

  const verifier = randomBytes(32).toString('base64url'), state = randomBytes(16).toString('base64url');
  const to = new URL(AUTH_URL);
  to.search = new URLSearchParams({
    callback_url: `${url.origin}/api/connect`, state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    key_label: 'Monetra', limit: SPENDING_LIMIT, expiration: '7-days',
  }).toString();
  return Response.json({ url: to.href }, { headers: { 'Set-Cookie': cookie(url, 'flow', seal(c.secret, 'flow', `${state}.${verifier}`)), 'Cache-Control': 'no-store' } });
}

async function comeBack(request: Request, url: URL, c: CoachConfig): Promise<Response> {
  // Every way back ends the sign-in: its cookie goes, and the page's address carries only the outcome
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  headers.append('Set-Cookie', cookie(url, 'flow', null));
  const done = (outcome: 'ok' | 'declined' | 'failed') => { headers.set('Location', `/?connect=${outcome}`); return new Response(null, { status: 303, headers }); };

  const code = url.searchParams.get('code'), sealed = readCookie(request, 'flow');
  if (!code) return done('declined');
  const [state, verifier] = (c.secret && sealed && unseal(c.secret, 'flow', sealed) || '').split('.');
  if (!state || !verifier || state !== url.searchParams.get('state')) return done('failed');
  const key = await exchange(code, verifier);
  if (!key) return done('failed');
  headers.append('Set-Cookie', cookie(url, 'key', seal(c.secret!, 'key', key)));
  return done('ok');
}

async function exchange(code: string, verifier: string): Promise<string | null> {
  try {
    const r = await fetch(EXCHANGE_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    const key = r.ok ? (await r.json() as { key?: unknown }).key : null;
    // Printable ASCII only: anything else couldn't be sent as a header
    if (typeof key === 'string' && /^[\x21-\x7e]{8,300}$/.test(key)) return key;
    console.warn(`[connect] OpenRouter gave no key (${r.status})`);
  } catch (e) {
    console.warn(`[connect] could not exchange the code (${e instanceof Error ? e.name : 'unknown'})`);
  }
  return null;
}
