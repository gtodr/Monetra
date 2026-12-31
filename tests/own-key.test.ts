/* Visitors' own accounts next to the free questions on the server's key; signing in is in connect.test.ts. No network. */
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCoach, resetLimits, type CreateMessage } from '../server/coach';
import { readConfig } from '../server/config';
import { extractionParams } from '../server/attachments';
import { metaOf } from '../server/guard';
import type { CoachMessage } from '../shared/coach-api';
import { textOnly, withoutThinking } from '../src/agent/loop';
import { connect, returned } from '../src/agent/connect';

const base = { LLM_API_KEY: 'server-key', LLM_MODEL: 'server-model', LLM_BASE_URL: 'https://server.example' };
const KEY = 'sk-visitor-123456';
const own = { client: 'a', ownKey: KEY };
const hello = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
const message = { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
const create: CreateMessage = async () => message as unknown as Anthropic.Message;

beforeEach(() => { resetLimits(); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a connected account on the server', () => {
  it('works when the server has no key or asks for an access code', async () => {
    const locked = readConfig({ ...base, LLM_ACCESS_CODE: 'code' });
    for (const c of [readConfig({}), locked]) {
      expect((await handleCoach('GET', undefined, c, undefined, own)).body).toMatchObject({ enabled: true, own: true });
      expect((await handleCoach('POST', hello, c, create, own)).status).toBe(200);
    }
  });

  it('a recording or replay ignores it', async () => {
    await handleCoach('GET', undefined, readConfig({ ...base, LLM_REPLAY: 'record' }), undefined, own).then(r => expect(r.body).toMatchObject({ model: 'server-model', replay: 'record' }));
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

  it('a request says who is asking and which question it belongs to', () => {
    const h = new Headers({ 'x-forwarded-for': '203.0.113.7', 'x-coach-turn': 't1' });
    expect(metaOf(h)).toEqual({ client: '203.0.113.7', access: null, turn: 't1' });
  });
});

describe('in the browser', () => {
  const page = (href: string) => {
    const session = new Map<string, string>(), replaced: string[] = [];
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v), removeItem: (k: string) => session.delete(k) });
    vi.stubGlobal('location', { href, assign: vi.fn() });
    vi.stubGlobal('history', { state: null, replaceState: (_s: unknown, _t: string, u: URL) => replaced.push(String(u)) });
    vi.stubGlobal('addEventListener', vi.fn());
    return { session, replaced };
  };

  it('leaves for OpenRouter and brings the question back, with the outcome out of the address bar', async () => {
    const { session, replaced } = page('https://monetra.example/?connect=ok&x=1');
    vi.stubGlobal('fetch', async () => Response.json({ url: 'https://openrouter.ai/auth?x' }));
    expect(await connect('Can I buy it?')).toBe(true);
    expect(location.assign).toHaveBeenCalledWith('https://openrouter.ai/auth?x');
    expect(returned()).toEqual({ outcome: 'ok', draft: 'Can I buy it?' });
    expect(replaced).toEqual(['https://monetra.example/?x=1']);
    expect(session.size).toBe(0);
  });

  it('stays on the page when connecting can’t start, and an ordinary visit is left alone', async () => {
    const { replaced } = page('https://monetra.example/?connect=<b>');
    vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
    expect(await connect('q')).toBe(false);
    expect(location.assign).not.toHaveBeenCalled();
    expect(returned()).toBeNull();
    expect(replaced).toEqual([]);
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
