/* Connecting OpenRouter (OAuth with PKCE). The key is only ever in an encrypted HttpOnly cookie: page scripts can't read it
 * and the server doesn't store it. OpenRouter and the model are faked; no network. */
import { createHash } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve } from '../server/http';
import { readConfig } from '../server/config';
import { resetLimits } from '../server/coach';

const SITE = 'https://monetra.example';
const KEY = 'sk-or-v1-visitor-key-1234567890';
const env = { LLM_API_KEY: 'server-key', LLM_MODEL: 'server-model', LLM_BASE_URL: 'https://server.example', LLM_FREE_TURNS: '1' };
const config = readConfig(env);
const hello = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
const reply = { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };

let sent: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
let exchange: () => Response, model: () => Response;

/** A browser's cookie jar, as far as these tests need it */
class Jar {
  readonly cookies = new Map<string, string>();
  readonly attributes = new Map<string, string>();
  take(r: Response) {
    for (const line of r.headers.getSetCookie()) {
      const [pair, ...rest] = line.split('; '), [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      this.attributes.set(name, rest.join('; '));
      if (/max-age=0/i.test(line)) this.cookies.delete(name); else this.cookies.set(name, value);
    }
    return r;
  }
  header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
}
let jar: Jar;
const call = async (method: string, path: string, o: { body?: string; headers?: Record<string, string>; site?: string; c?: typeof config; jar?: Jar } = {}) => {
  const j = o.jar ?? jar, cookie = j.header();
  const r = await serve(new Request(`${o.site ?? SITE}${path}`, { method, body: o.body, headers: { 'x-forwarded-for': '203.0.113.7', ...(cookie && { cookie }), ...o.headers } }), o.c ?? config);
  return j.take(r);
};
const start = async () => new URL((await (await call('POST', '/api/connect')).json()).url);
const back = (q: Record<string, string>) => call('GET', `/api/connect?${new URLSearchParams(q)}`);
const connect = async () => back({ code: 'the-code', state: (await start()).searchParams.get('state')! });
const status = async () => (await call('GET', '/api/coach')).json();
const ask = (headers = {}) => call('POST', '/api/coach', { body: hello, headers });

beforeEach(() => {
  resetLimits(); sent = []; jar = new Jar();
  exchange = () => Response.json({ key: KEY }); model = () => Response.json(reply);
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
    return String(url).endsWith('/auth/keys') ? exchange() : model();
  });
  for (const f of ['warn', 'info', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('starting', () => {
  it('sends the visitor to OpenRouter with an S256 challenge, a state, a suggested spending limit and an expiry', async () => {
    const url = await start(), q = url.searchParams;
    expect(url.origin + url.pathname).toBe('https://openrouter.ai/auth');
    expect(q.get('callback_url')).toBe(`${SITE}/api/connect`);
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(q.get('state')!.length).toBeGreaterThanOrEqual(22);
    expect(Number(q.get('limit'))).toBeGreaterThan(0);
    expect(q.get('expiration')).toBe('7-days');
  });

  it('never reuses a challenge or state, and the verifier is neither in the URL nor readable in the cookie', async () => {
    const a = await start(), b = await start();
    expect(a.searchParams.get('state')).not.toBe(b.searchParams.get('state'));
    expect(a.searchParams.get('code_challenge')).not.toBe(b.searchParams.get('code_challenge'));
    expect([...jar.attributes.values()][0]).toMatch(/HttpOnly/);
    await back({ code: 'c', state: b.searchParams.get('state')! });
    const verifier = String(sent[0].body.code_verifier);
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(b.searchParams.get('code_challenge'));
    expect(b.href).not.toContain(verifier);
  });

  it('refuses a request from another site', async () => {
    expect((await call('POST', '/api/connect', { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await call('POST', '/api/connect', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await call('POST', '/api/connect', { headers: { origin: SITE, 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
  });
});

describe('coming back', () => {
  it('exchanges the code once and returns to the page without the code or the key in the address', async () => {
    const r = await connect();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://openrouter.ai/api/v1/auth/keys');
    expect(sent[0].body).toMatchObject({ code: 'the-code', code_challenge_method: 'S256' });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/?connect=ok');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.text()).toBe('');
  });

  it('keeps the key encrypted in a cookie that scripts and other sites can’t use', async () => {
    await connect();
    expect(jar.cookies.size).toBe(1);   // the sign-in cookie is gone
    const [name, value] = [...jar.cookies][0];
    expect(jar.attributes.get(name)).toMatch(/HttpOnly/);
    expect(jar.attributes.get(name)).toMatch(/Secure/);
    expect(jar.attributes.get(name)).toMatch(/SameSite=Strict/);
    expect(jar.attributes.get(name)).not.toMatch(/Max-Age|Expires/i);   // ends with the browser session
    for (const text of [value, Buffer.from(value, 'base64url').toString('latin1')]) expect(text).not.toContain('visitor-key');
  });

  it.each([
    ['a wrong state', { code: 'c', state: 'someone-elses' }],
    ['no state', { code: 'c' }],
  ])('%s: nothing is exchanged', async (_, q) => {
    await start();
    expect((await back(q as Record<string, string>)).headers.get('location')).toBe('/?connect=failed');
    expect(sent).toHaveLength(0);
    expect(jar.cookies.size).toBe(0);
  });

  it('a state from another browser is refused, and a used one can’t be used again', async () => {
    const state = (await start()).searchParams.get('state')!;
    const other = await call('GET', `/api/connect?code=c&state=${state}`, { jar: new Jar() });
    expect(other.headers.get('location')).toBe('/?connect=failed');
    await back({ code: 'c', state });
    expect((await back({ code: 'c', state })).headers.get('location')).toBe('/?connect=failed');
    expect(sent).toHaveLength(1);
  });

  it('coming back after ten minutes is too late', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const state = (await start()).searchParams.get('state')!;
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await back({ code: 'c', state })).headers.get('location')).toBe('/?connect=failed');
    expect(sent).toHaveLength(0);
  });

  it('declining comes back without a code: said as such, and nothing is connected', async () => {
    await start();
    expect((await call('GET', '/api/connect')).headers.get('location')).toBe('/?connect=declined');
    expect(await status()).not.toHaveProperty('own');
  });

  it.each([
    ['refuses the code', () => Response.json({ error: { message: 'Invalid code' } }, { status: 400 })],
    ['answers nonsense', () => new Response('<html>')],
    ['sends no key', () => Response.json({ key: 42 })],
    ['can’t be reached', () => { throw new TypeError('fetch failed'); }],
  ])('OpenRouter %s: not connected', async (_, r) => {
    exchange = r as () => Response;
    expect((await connect()).headers.get('location')).toBe('/?connect=failed');
    expect(await status()).not.toHaveProperty('own');
  });
});

describe('connected', () => {
  it('questions go to OpenRouter on the visitor’s key, and the free ones aren’t used', async () => {
    await connect();
    expect(await status()).toEqual({ enabled: true, model: 'deepseek/deepseek-v4.1-flash', maxToolRounds: 6, replay: null, own: true });
    for (let i = 0; i < 3; i++) expect((await ask()).status).toBe(200);
    expect(sent[1].url).toMatch(/^https:\/\/openrouter\.ai\/api\/v1\/messages/);
    expect(sent[1].auth).toBe(`Bearer ${KEY}`);
    expect(sent[1].body.model).toBe('deepseek/deepseek-v4.1-flash');
    await call('DELETE', '/api/connect');
    expect(await status()).toMatchObject({ enabled: true, model: 'server-model', free: { left: 1 } });
    await ask();
    expect(sent.at(-1)).toMatchObject({ auth: 'Bearer server-key' });
  });

  it('a key pasted into a header is ignored: connecting is the only way', async () => {
    await ask({ 'x-coach-key': KEY, 'x-coach-provider': 'claude' });
    expect(sent[0].auth).toBe('Bearer server-key');
  });

  it.each([
    [401, 'User not found.'], [402, 'Insufficient credits'], [403, 'Key limit exceeded'],
  ])('OpenRouter answers %i (revoked, out of credit, at its limit): the visitor is asked to reconnect, and the server’s key isn’t used', async (code, message) => {
    await connect();
    model = () => Response.json({ type: 'error', error: { type: 'x', message: `${message} ${KEY}` } }, { status: code });
    const r = await ask();
    expect(await r.json()).toMatchObject({ error: { type: 'own_key' } });
    expect(sent.slice(1).every(s => s.url.startsWith('https://openrouter.ai/'))).toBe(true);
  });

  it('a changed cookie, or one from before the server’s secret changed, is dropped rather than trusted', async () => {
    await connect();
    const [name, value] = [...jar.cookies][0];
    const flipped = value.slice(0, 20) + (value[20] === 'A' ? 'B' : 'A') + value.slice(21);
    jar.cookies.set(name, flipped);
    expect(await status()).not.toHaveProperty('own');
    expect(jar.cookies.has(name)).toBe(false);
    jar.cookies.set(name, value);
    await call('GET', '/api/coach', { c: readConfig({ ...env, LLM_API_KEY: 'rotated' }) });
    expect(jar.cookies.has(name)).toBe(false);
  });

  it('expires after seven days even if the browser keeps its session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await connect();
    vi.setSystemTime(Date.now() + 8 * 24 * 3600_000);
    expect(await status()).not.toHaveProperty('own');
  });

  it('a sign-in cookie can’t be passed off as a connected key', async () => {
    await connect();
    const name = [...jar.cookies.keys()][0];
    jar.cookies.clear();
    await start();
    jar.cookies.set(name, [...jar.cookies.values()][0]);
    expect(await status()).not.toHaveProperty('own');
  });

  it('the key and the code never reach a reply, a header the page can read, or the log', async () => {
    const seen: string[] = [];
    const keep = async (r: Response) => { seen.push(await r.text(), [...r.headers].filter(([k]) => k !== 'set-cookie').join()); };
    await keep(await connect());
    model = () => Response.json({ error: { message: `about ${KEY}` } }, { status: 400 });
    await keep(await ask()); await keep(await call('GET', '/api/coach'));
    const log = JSON.stringify([console.warn, console.info, console.error].map(f => vi.mocked(f).mock.calls));
    for (const secret of [KEY, 'the-code']) expect(seen.join() + log).not.toContain(secret);
  });
});

describe('setup', () => {
  it('works on localhost over http, where Secure cookies are left out', async () => {
    const r = await call('POST', '/api/connect', { site: 'http://localhost:5173' });
    expect(new URL((await r.json()).url).searchParams.get('callback_url')).toBe('http://localhost:5173/api/connect');
    expect(r.headers.getSetCookie()[0]).not.toMatch(/Secure/);
  });

  it('without any server secret there is nothing to encrypt with, so connecting is off', async () => {
    expect((await call('POST', '/api/connect', { c: readConfig({}) })).status).toBe(503);
    expect((await call('POST', '/api/connect', { c: readConfig({ COACH_SECRET: 'a-long-random-secret-value-0123456789' }) })).status).toBe(200);
  });

  it('other paths and methods are refused', async () => {
    expect((await call('PUT', '/api/connect')).status).toBe(405);
    expect((await call('GET', '/api/other')).status).toBe(404);
  });
});

// keeps the fake reply's type honest
reply satisfies Partial<Record<keyof Anthropic.Message, unknown>>;
