/* #29: /api/coach takes an access code and limits how often it calls the model provider. Model calls are faked. */
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCoach, resetLimits, type CreateMessage } from '../server/coach';
import { readConfig } from '../server/config';
import { accessOk, clientOf } from '../server/guard';
import { Usage } from '../server/usage';
import { getStatus, callCoach } from '../src/agent/api';

const base = { LLM_API_KEY: 'test-key', LLM_MODEL: 'deepseek-flash' };
const hello = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
function fake() {
  const calls: unknown[] = [];
  const create: CreateMessage = async p => {
    calls.push(p);
    return { id: 'm', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [{ type: 'text', text: 'Hello!' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
  };
  return { calls, create };
}
const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k] ?? null });

beforeEach(() => resetLimits());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('access code', () => {
  it('no code set: open; code set: only the exact code passes', () => {
    expect(accessOk(undefined, null)).toBe(true);
    expect(accessOk('open-sesame', null)).toBe(false);
    expect(accessOk('open-sesame', '')).toBe(false);
    expect(accessOk('open-sesame', 'open-sesam')).toBe(false);
    expect(accessOk('open-sesame', 'Open-Sesame')).toBe(false);
    expect(accessOk('open-sesame', ' open-sesame ')).toBe(true);
  });

  it('GET without the code says the AI coach is off and names no model; with it, it is on', async () => {
    const c = readConfig({ ...base, LLM_ACCESS_CODE: 'open-sesame' });
    expect((await handleCoach('GET', undefined, c, undefined, { access: null })).body).toEqual({ enabled: false, model: null, maxToolRounds: 6, replay: null, access: 'required' });
    expect((await handleCoach('GET', undefined, c, undefined, { access: 'open-sesame' })).body).toMatchObject({ enabled: true, model: 'deepseek-flash' });
  });

  it('POST without the right code is refused before anything reaches the provider', async () => {
    const c = readConfig({ ...base, LLM_ACCESS_CODE: 'open-sesame' }), f = fake();
    const r = await handleCoach('POST', hello, c, f.create, { access: 'guess', client: 'a' });
    expect(r).toMatchObject({ status: 401, body: { error: { type: 'forbidden' } } });
    expect(f.calls).toHaveLength(0);
    expect((await handleCoach('POST', hello, c, f.create, { access: 'open-sesame', client: 'a' })).status).toBe(200);
    expect(f.calls).toHaveLength(1);
  });
});

describe('rate limit', () => {
  const take = (u: Usage, client: string, now: number) => u.take(client, { own: false, callsPerTurn: 1 }, now);

  it('per client per clock minute, then free again', async () => {
    const u = new Usage(readConfig({ LLM_RATE_PER_MIN: '2' })), t = Date.parse('2026-11-04T12:00:00Z');
    expect((await take(u, 'a', t)).ok).toBe(true);
    expect((await take(u, 'a', t + 1000)).ok).toBe(true);
    expect(await take(u, 'a', t + 2000)).toEqual({ ok: false, reason: 'minute', retryAfter: 58 });
    expect((await take(u, 'b', t + 2000)).ok).toBe(true);
    expect((await take(u, 'a', t + 60_000)).ok).toBe(true);
  });

  it('a daily total for the whole server, reset at midnight UTC', async () => {
    const u = new Usage(readConfig({ LLM_RATE_PER_DAY: '3' })), t = Date.parse('2026-11-04T23:59:00Z');
    for (const x of ['a', 'b', 'c']) expect((await take(u, x, t)).ok).toBe(true);
    expect(await take(u, 'd', t)).toEqual({ ok: false, reason: 'day', retryAfter: 60 });
    expect((await take(u, 'd', t + 61_000)).ok).toBe(true);
  });

  it('a limited request never reaches the provider; other clients still get through', async () => {
    const c = readConfig({ ...base, LLM_RATE_PER_MIN: '1' }), f = fake();
    expect((await handleCoach('POST', hello, c, f.create, { client: 'a' })).status).toBe(200);
    const r = await handleCoach('POST', hello, c, f.create, { client: 'a' });
    expect(r).toMatchObject({ status: 429, body: { error: { type: 'rate_limited' } } });
    expect(f.calls).toHaveLength(1);
    expect((await handleCoach('POST', hello, c, f.create, { client: 'b' })).status).toBe(200);
  });

  it('limits come from the environment, with defaults and bounds', () => {
    expect(readConfig({})).toMatchObject({ accessCode: undefined, ratePerMinute: 30, ratePerDay: 1000 });
    expect(readConfig({ LLM_RATE_PER_MIN: '5', LLM_RATE_PER_DAY: '200', LLM_ACCESS_CODE: ' x ' })).toMatchObject({ ratePerMinute: 5, ratePerDay: 200, accessCode: 'x' });
    expect(readConfig({ LLM_RATE_PER_MIN: '0', LLM_RATE_PER_DAY: 'lots' })).toMatchObject({ ratePerMinute: 30, ratePerDay: 1000 });
  });

  it('the client is the first x-forwarded-for address, else x-real-ip, else the socket', () => {
    expect(clientOf(headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }))).toBe('203.0.113.7');
    expect(clientOf(headers({ 'x-real-ip': '198.51.100.2' }))).toBe('198.51.100.2');
    expect(clientOf(headers({}), '127.0.0.1')).toBe('127.0.0.1');
    expect(clientOf(headers({}))).toBe('unknown');
  });
});

describe('the page', () => {
  function browser(href: string) {
    const store = new Map<string, string>(), sent: Record<string, string>[] = [];
    const replaceState = vi.fn();
    vi.stubGlobal('location', { href });
    vi.stubGlobal('history', { state: null, replaceState });
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal('fetch', vi.fn(async (...args: [string, RequestInit?]) => {
      sent.push({ ...(args[1]?.headers as Record<string, string>) });
      return new Response(JSON.stringify({ enabled: true, model: 'm', maxToolRounds: 6, content: [], stop_reason: 'end_turn' }), { status: 200 });
    }));
    return { sent, replaceState };
  }

  it('takes the code from a shared link once, sends it with every request, and removes it from the address bar', async () => {
    const b = browser('https://monetra.example/?access=open-sesame&tab=plan');
    await getStatus();
    expect(b.sent[0]['x-coach-access']).toBe('open-sesame');
    expect(String(b.replaceState.mock.calls[0][2])).toBe('https://monetra.example/?tab=plan');
    vi.stubGlobal('location', { href: 'https://monetra.example/?tab=plan' });
    await callCoach([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
    expect(b.sent[1]).toMatchObject({ 'x-coach-access': 'open-sesame', 'Content-Type': 'application/json' });
  });

  it('no code anywhere: no header', async () => {
    const b = browser('https://monetra.example/');
    await getStatus();
    expect(b.sent[0]).not.toHaveProperty('x-coach-access');
  });
});
