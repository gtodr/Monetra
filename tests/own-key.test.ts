/* Visitors' own API keys and the free questions on the server's key. No network: fetch and the model are faked. */
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCoach, resetLimits, type CreateMessage } from '../server/coach';
import { readConfig } from '../server/config';
import { extractionParams } from '../server/attachments';
import { metaOf } from '../server/guard';
import { parseOwnKey } from '../shared/own-key';
import type { CoachMessage } from '../shared/coach-api';
import { callCoach, getStatus } from '../src/agent/api';
import { textOnly, withoutThinking } from '../src/agent/loop';
import { OwnKeyStore } from '../src/agent/own-key';

const base = { LLM_API_KEY: 'server-key', LLM_MODEL: 'server-model', LLM_BASE_URL: 'https://server.example' };
const KEY = 'sk-visitor-123456';
const own = { client: 'a', ownKey: KEY, ownProvider: 'claude' };
const hello = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
const message = { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
const create: CreateMessage = async () => message as unknown as Anthropic.Message;

/** Fake the provider at the network level, so the real SDK client is used */
function provider(status = 200, body: unknown = message) {
  const seen: { url: string; headers: Headers; body: { model: string } }[] = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json(body, { status });
  });
  return seen;
}

beforeEach(() => { resetLimits(); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('own key on the server', () => {
  it('goes to the chosen provider’s fixed address with its own model, not to the server’s provider', async () => {
    const seen = provider();
    expect((await handleCoach('POST', hello, readConfig({ ...base, LLM_THINKING: 'off' }), undefined, own)).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/messages/);
    expect(seen[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(seen[0].body.model).toBe('claude-opus-5-6');
    expect(seen[0].body).not.toHaveProperty('thinking');
  });

  it('the next visitor without a key is back on the server’s key', async () => {
    const seen = provider();
    await handleCoach('POST', hello, readConfig(base), undefined, own);
    await handleCoach('POST', hello, readConfig(base), undefined, { client: 'b' });
    expect(seen[1].url).toMatch(/^https:\/\/server\.example/);
    expect(seen[1].headers.get('authorization')).toBe('Bearer server-key');
  });

  it('works when the server has no key or asks for an access code', async () => {
    const locked = readConfig({ ...base, LLM_ACCESS_CODE: 'code' });
    for (const c of [readConfig({}), locked]) {
      expect((await handleCoach('GET', undefined, c, undefined, own)).body).toEqual({ enabled: true, model: 'claude-opus-5-6', maxToolRounds: 6, replay: null, own: true });
      expect((await handleCoach('POST', hello, c, create, own)).status).toBe(200);
    }
  });

  it('an unknown provider or malformed key is refused and never falls back to the server’s key', async () => {
    const seen = provider();
    for (const meta of [{ ...own, ownProvider: 'https://evil.example' }, { ...own, ownProvider: 'constructor' }, { ...own, ownKey: 'short' }]) {
      expect(await handleCoach('POST', hello, readConfig(base), undefined, meta)).toMatchObject({ status: 400, body: { error: { type: 'own_key' } } });
    }
    expect(seen).toHaveLength(0);
    expect(parseOwnKey('deepseek', 'has space inside')).toBeNull();
    expect(parseOwnKey('deepseek', `  ${KEY} `)).toEqual({ provider: 'deepseek', key: KEY });
  });

  it.each([
    [401, { error: { type: 'authentication_error', message: `bad ${KEY}` } }, 'own_key'],
    [402, { error: { message: 'Insufficient Balance' } }, 'own_key'],
    [400, { error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }, 'own_key'],
    [400, { error: { type: 'invalid_request_error', message: `something about ${KEY}` } }, 'bad_request'],
  ])('provider answers %i: the visitor learns why, and the key appears in neither the reply nor the log', async (status, body, type) => {
    provider(status, body);
    const r = await handleCoach('POST', hello, readConfig(base), undefined, own);
    expect(r.body).toMatchObject({ error: { type } });
    expect(JSON.stringify(r.body)).not.toContain(KEY);
    expect(JSON.stringify([vi.mocked(console.warn).mock.calls, vi.mocked(console.info).mock.calls])).not.toContain(KEY);
  });

  it('a recording or replay ignores it', async () => {
    const seen = provider();
    await handleCoach('GET', undefined, readConfig({ ...base, LLM_REPLAY: 'record' }), undefined, own).then(r => expect(r.body).toMatchObject({ model: 'server-model', replay: 'record' }));
    expect(seen).toHaveLength(0);
  });

  it('files: Claude models are not asked to turn thinking off', () => {
    const input = { purpose: 'attachment' as const, name: 'a.txt', content: [{ type: 'text' as const, text: 'x' }] };
    expect(extractionParams(input, 'claude-opus-5-6')).not.toHaveProperty('thinking');
    expect(extractionParams(input, 'deepseek-flash').thinking).toEqual({ type: 'disabled' });
  });
});

describe('free questions', () => {
  const c = readConfig({ ...base, LLM_FREE_TURNS: '2', LLM_RATE_PER_MIN: '600' });
  const post = (client: string, turn: string | null, now?: number) => handleCoach('POST', hello, c, create, { client, turn, now });

  it('counts questions, not model calls; then asks for a key, while other visitors still get theirs', async () => {
    for (const t of ['1', '1', '1', '2']) expect((await post('a', t)).status).toBe(200);
    expect(await post('a', '3')).toMatchObject({ status: 429, body: { error: { type: 'free_limit' } } });
    expect((await post('a', '2')).status).toBe(200);   // the question under way can finish
    expect((await post('b', '1')).status).toBe(200);
    expect((await handleCoach('POST', hello, c, create, { ...own, turn: '3' })).status).toBe(200);
  });

  it('GET says how many are left, and turns the AI coach off at zero', async () => {
    const get = async () => (await handleCoach('GET', undefined, c, undefined, { client: 'a' })).body;
    expect(await get()).toMatchObject({ enabled: true, free: { limit: 2, left: 2 } });
    await post('a', '1'); await post('a', '2');
    expect(await get()).toMatchObject({ enabled: false, free: { limit: 2, left: 0 } });
  });

  it('without a turn id every call counts, and one id can’t be reused forever', async () => {
    await post('a', null); await post('a', null);
    expect((await post('a', null)).status).toBe(429);
    let n = 0;
    while (n < 50 && (await post('b', 'same')).status === 200) n++;
    expect(n).toBe(c.maxToolRounds + 6);
  });

  it('comes back the next day (UTC)', async () => {
    const t = Date.parse('2026-12-30T23:59:00Z');
    await post('a', '1', t); await post('a', '2', t);
    expect((await post('a', '3', t)).status).toBe(429);
    expect((await post('a', '3', t + 61_000)).status).toBe(200);
  });

  it('LLM_FREE_TURNS: unset means no limit, 0 means own keys only', async () => {
    expect(readConfig({}).freeTurns).toBeUndefined();
    expect(readConfig({ LLM_FREE_TURNS: 'lots' }).freeTurns).toBeUndefined();
    expect(readConfig({ LLM_FREE_TURNS: '0' }).freeTurns).toBe(0);
  });

  it('both entry points read the same headers', () => {
    const h = new Headers({ 'x-forwarded-for': '203.0.113.7', 'x-coach-key': KEY, 'x-coach-provider': 'claude', 'x-coach-turn': 't1' });
    expect(metaOf(h)).toEqual({ client: '203.0.113.7', access: null, turn: 't1', ownKey: KEY, ownProvider: 'claude' });
  });
});

describe('in the browser', () => {
  it('keeps the key in sessionStorage only and sends it as headers, never in the body', async () => {
    const session = new Map<string, string>(), local = vi.fn();
    const sent: RequestInit[] = [];
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v), removeItem: (k: string) => session.delete(k) });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: local });
    vi.stubGlobal('location', { href: 'https://monetra.example/' });
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => { sent.push(init); return Response.json({ enabled: true, content: [] }); });
    expect(OwnKeyStore.set('claude', 'nope')).toBe(false);
    expect(OwnKeyStore.set('claude', KEY)).toBe(true);
    await getStatus();
    await callCoach([], 't1');
    expect(sent[0].headers).toEqual({ 'x-coach-key': KEY, 'x-coach-provider': 'claude' });
    expect(sent[1].headers).toMatchObject({ 'x-coach-key': KEY, 'x-coach-turn': 't1' });
    expect(String(sent[1].body)).not.toContain(KEY);
    expect(local).not.toHaveBeenCalled();
    OwnKeyStore.clear();
    await getStatus();
    expect(sent[2].headers).toEqual({});
  });

  const history: CoachMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Can I buy it?' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }, { type: 'tool_use', id: 't', name: 'get_profile', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '{}' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'ok', signature: 's' }, { type: 'text', text: 'Yes.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Thanks' }] },
  ];
  it('another provider gets the words only, with turns still alternating', () => {
    expect(textOnly(history)).toEqual([history[0], { role: 'assistant', content: [{ type: 'text', text: 'Yes.' }] }, history[4]]);
    expect(textOnly([history[0], history[1], history[4]])).toEqual([{ role: 'user', content: [...history[0].content, ...history[4].content] }]);
    expect(history[0].content).toHaveLength(1);
  });
  it('withoutThinking keeps tool calls paired with their results', () => {
    const out = withoutThinking(history);
    expect(JSON.stringify(out)).not.toContain('thinking');
    expect(out[1].content).toEqual([{ type: 'tool_use', id: 't', name: 'get_profile', input: {} }]);
    expect(withoutThinking([{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: '' }] }])[0].content).toEqual([{ type: 'text', text: '(no reply)' }]);
  });
});
