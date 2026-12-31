/* Limits that hold across server instances (counts in Redis), and the site-wide daily cap on free questions.
 * Tested through /api/coach only. The Redis REST API and the model are faked; no network.
 * resetLimits() clears what one server instance remembers, so calling it mid-test stands for a restart or another instance.
 */
import { createHash } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCoach, resetLimits, type CreateMessage } from '../server/coach';
import { readConfig } from '../server/config';

const KV = { KV_REST_API_URL: 'https://redis.example', KV_REST_API_TOKEN: 'redis-token-123' };
const base = { LLM_API_KEY: 'server-key', LLM_MODEL: 'server-model', LLM_RATE_PER_MIN: '600' };
const own = { ownKey: 'sk-visitor-123456', ownProvider: 'claude' };
const hello = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
const NOON = Date.parse('2026-12-30T12:00:00Z'), MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const IP = '203.0.113.7';

let now = NOON, modelCalls = 0;
const create: CreateMessage = async () => {
  modelCalls++;
  return { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'Hello!' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
};

/** The commands counting needs, with expiry on the test's clock. Anything else is an error, as Redis would answer */
class FakeRedis {
  readonly data = new Map<string, { value: string; until: number | null }>();
  readonly log: string[][] = [];

  private entry(k: string) {
    const e = this.data.get(k);
    if (e?.until != null && e.until <= now) { this.data.delete(k); return undefined; }
    return e;
  }
  private add(k: string, by: number) {
    const e = this.entry(k), n = Number(e?.value ?? 0) + by;
    this.data.set(k, { value: String(n), until: e?.until ?? null });
    return n;
  }
  run(raw: unknown[]): { result: unknown } | { error: string } {
    const [name, ...a] = raw.map(String), cmd = name.toUpperCase(), flags = a.map(x => x.toUpperCase());
    this.log.push([cmd, ...a]);
    switch (cmd) {
      case 'GET': return { result: this.entry(a[0])?.value ?? null };
      case 'MGET': return { result: a.map(k => this.entry(k)?.value ?? null) };
      case 'INCR': return { result: this.add(a[0], 1) };
      case 'DECR': return { result: this.add(a[0], -1) };
      case 'INCRBY': return { result: this.add(a[0], Number(a[1])) };
      case 'DECRBY': return { result: this.add(a[0], -Number(a[1])) };
      case 'DEL': return { result: a.filter(k => this.data.delete(k)).length };
      case 'SET': {
        if (flags.includes('NX') && this.entry(a[0])) return { result: null };
        const ex = flags.indexOf('EX', 2);
        this.data.set(a[0], { value: a[1], until: ex > 0 ? now + Number(a[ex + 1]) * 1000 : null });
        return { result: 'OK' };
      }
      case 'EXPIRE': {
        const e = this.entry(a[0]);
        if (!e || (flags.includes('NX') && e.until != null)) return { result: 0 };
        e.until = now + Number(a[1]) * 1000;
        return { result: 1 };
      }
      default: return { error: `ERR unknown command '${cmd}'` };
    }
  }
  /** Upstash REST: one command at the root, several at /pipeline or /multi-exec */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== KV.KV_REST_API_URL) throw new Error(`Unexpected request to ${url.origin}`);
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${KV.KV_REST_API_TOKEN}`) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    await new Promise(r => setTimeout(r, 1));   // let simultaneous requests interleave
    const body = JSON.parse(String(init?.body));
    const many = url.pathname === '/pipeline' || url.pathname === '/multi-exec';
    const out = many ? body.map((c: unknown[]) => this.run(c)) : this.run(body);
    return Response.json(out, { status: !many && 'error' in out ? 400 : 200 });
  };
}

let redis: FakeRedis;
const config = (env: Record<string, string> = {}) => readConfig({ ...base, ...KV, ...env });
const ask = (c: ReturnType<typeof config>, client: string, turn: string, extra = {}) => handleCoach('POST', hello, c, create, { client, turn, now, ...extra });
const status = async (c: ReturnType<typeof config>, client: string, extra = {}) => (await handleCoach('GET', undefined, c, undefined, { client, now, ...extra })).body;
const FREE_LIMIT = { status: 429, body: { error: { type: 'free_limit' } } };
const LIMITED = { status: 429, body: { error: { type: 'rate_limited' } } };

beforeEach(() => {
  now = NOON; modelCalls = 0; redis = new FakeRedis();
  resetLimits();
  vi.stubGlobal('fetch', redis.fetch);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('counts in Redis', () => {
  const c = config({ LLM_FREE_TURNS: '2' });

  it('free questions survive a restart', async () => {
    expect((await ask(c, IP, '1')).status).toBe(200);
    resetLimits();
    expect(await status(c, IP)).toMatchObject({ enabled: true, free: { limit: 2, left: 1 } });
    expect((await ask(c, IP, '2')).status).toBe(200);
    resetLimits();
    expect(await ask(c, IP, '3')).toMatchObject(FREE_LIMIT);
    expect(await status(c, IP)).toMatchObject({ enabled: false, free: { limit: 2, left: 0 } });
    expect((await ask(c, '198.51.100.2', '1')).status).toBe(200);
    expect(modelCalls).toBe(3);
  });

  it('the calls of one question count once, whichever instance answers them', async () => {
    for (const turn of ['1', '1', '1', '2', '1']) { resetLimits(); expect((await ask(c, IP, turn)).status).toBe(200); }
    resetLimits();
    expect(await ask(c, IP, '3')).toMatchObject(FREE_LIMIT);
    expect((await ask(c, IP, '2')).status).toBe(200);   // the question under way can finish
  });

  it('one question id covers a bounded number of calls across instances', async () => {
    let n = 0;
    while (n < 50 && (await ask(c, IP, 'same')).status === 200) { n++; resetLimits(); }
    expect(n).toBe(c.maxToolRounds + 6);
  });

  it('simultaneous questions can’t share the last free one', async () => {
    await ask(c, IP, 'first');
    const r = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(t => ask(c, IP, t)));
    expect(r.filter(x => x.status === 200)).toHaveLength(1);
    expect(modelCalls).toBe(2);
    expect(await status(c, IP)).toMatchObject({ free: { left: 0 } });
  });

  it('opening the page doesn’t use up a question', async () => {
    for (let i = 0; i < 5; i++) expect(await status(c, IP)).toMatchObject({ free: { left: 2 } });
  });

  it('free questions come back the next day (UTC)', async () => {
    now = Date.parse('2026-12-30T23:59:00Z');
    await ask(c, IP, '1'); await ask(c, IP, '2');
    expect(await ask(c, IP, '3')).toMatchObject(FREE_LIMIT);
    now += 2 * MINUTE;
    resetLimits();
    expect((await ask(c, IP, '3')).status).toBe(200);
  });

  it('the server’s daily total is shared by all instances and resets at midnight UTC', async () => {
    const d = config({ LLM_RATE_PER_DAY: '2' });
    for (const client of ['a', 'b']) { resetLimits(); expect((await ask(d, client, '1')).status).toBe(200); }
    resetLimits();
    expect(await ask(d, 'c', '1')).toMatchObject(LIMITED);
    now += DAY;
    expect((await ask(d, 'c', '1')).status).toBe(200);
  });

  it('the per-minute limit is shared by all instances, and other visitors still get through', async () => {
    const m = config({ LLM_RATE_PER_MIN: '1' });
    expect((await ask(m, 'a', '1')).status).toBe(200);
    resetLimits();
    expect(await ask(m, 'a', '1')).toMatchObject(LIMITED);
    expect((await ask(m, 'b', '1')).status).toBe(200);
    now += MINUTE + 1;
    expect((await ask(m, 'a', '1')).status).toBe(200);
  });

  it('every key expires within two days', async () => {
    await ask(c, IP, '1'); await ask(c, IP, '2'); await ask(c, IP, '3');
    expect(redis.data.size).toBeGreaterThan(0);
    for (const [key, e] of redis.data) {
      expect(e.until, `${key} never expires`).not.toBeNull();
      expect(e.until! - now, key).toBeLessThanOrEqual(2 * DAY);
    }
  });

  it('Redis never sees the visitor’s address, not even as a plain hash that can be looked up', async () => {
    await ask(c, IP, '1'); await status(c, IP);
    const sent = JSON.stringify(redis.log);
    expect(redis.log.length).toBeGreaterThan(0);
    expect(sent).not.toContain(IP);
    expect(sent).not.toContain(createHash('sha256').update(IP).digest('hex').slice(0, 16));
  });

  it('a replay counts nothing', async () => {
    await status(config({ LLM_REPLAY: 'replay', LLM_REPLAY_FILE: 'recordings/none.json', LLM_FREE_TURNS: '2' }), IP);
    expect(redis.log).toHaveLength(0);
  });
});

describe('Redis can’t be used', () => {
  const c = config({ LLM_FREE_TURNS: '2' });
  const broken: [string, () => Promise<Response>][] = [
    ['unreachable', async () => { throw new TypeError(`fetch failed ${KV.KV_REST_API_TOKEN}`); }],
    ['answers 500', async () => new Response('oops', { status: 500 })],
    ['rejects the token', async () => Response.json({ error: 'Unauthorized' }, { status: 401 })],
    ['fails inside a pipeline', async () => Response.json([{ error: 'ERR max requests limit exceeded' }, { error: 'ERR max requests limit exceeded' }])],
  ];

  it.each(broken)('%s: no free AI, rather than unlimited; the page uses the rule-based coach', async (_, fetch) => {
    vi.stubGlobal('fetch', fetch);
    expect(await status(c, IP)).toMatchObject({ enabled: false });
    expect(await ask(c, IP, '1')).toMatchObject({ status: 503, body: { error: { type: 'upstream' } } });
    expect(modelCalls).toBe(0);
  });

  it.each(broken)('%s: visitors with their own key still get answers', async (_, fetch) => {
    vi.stubGlobal('fetch', fetch);
    expect(await status(c, IP, own)).toMatchObject({ enabled: true, own: true });
    expect((await ask(c, IP, '1', own)).status).toBe(200);
  });

  it('the Redis token appears in neither the reply nor the log', async () => {
    vi.stubGlobal('fetch', broken[0][1]);
    const r = await ask(c, IP, '1');
    expect(r.status).toBe(503);
    const logged = [console.warn, console.error, console.info].flatMap(f => vi.mocked(f).mock.calls.flat().map(x => (x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x))));
    expect(JSON.stringify(r.body) + logged.join()).not.toContain(KV.KV_REST_API_TOKEN);
  });

  it('a Redis that never answers doesn’t hang the page', async () => {
    vi.stubGlobal('fetch', (_: string, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))));
    const late = new Promise(r => setTimeout(() => r('still waiting'), 4_000));
    expect(await Promise.race([status(c, IP), late])).toMatchObject({ enabled: false });
  });
});

describe('without Redis settings (local development)', () => {
  it('counts in memory and makes no Redis request', async () => {
    const c = readConfig({ ...base, LLM_FREE_TURNS: '1' });
    expect((await ask(c, IP, '1')).status).toBe(200);
    expect(await ask(c, IP, '2')).toMatchObject(FREE_LIMIT);
    expect(redis.log).toHaveLength(0);
  });
});

// LLM_FREE_SITE_PER_DAY: free questions per day for all visitors together. The same rules hold with counts in memory
describe.each([['Redis', KV], ['memory', {}]])('site-wide cap on free questions, counts in %s', (_, store) => {
  const c = readConfig({ ...base, ...store, LLM_FREE_TURNS: '2', LLM_FREE_SITE_PER_DAY: '3' });

  it('stops visitors who still have questions of their own, with the same choice as their own limit', async () => {
    for (const client of ['a', 'b', 'c']) expect((await ask(c, client, '1')).status).toBe(200);
    expect(await ask(c, 'd', '1')).toMatchObject(FREE_LIMIT);
    expect(await ask(c, 'a', '2')).toMatchObject(FREE_LIMIT);
    expect(await status(c, 'd')).toMatchObject({ enabled: false, free: { left: 0 } });
    expect(modelCalls).toBe(3);
  });

  it('counts questions, not model calls, and lets one under way finish', async () => {
    for (const turn of ['1', '1', '1', '2']) expect((await ask(c, 'a', turn)).status).toBe(200);
    expect((await ask(c, 'b', '1')).status).toBe(200);
    expect(await ask(c, 'c', '1')).toMatchObject(FREE_LIMIT);
    expect((await ask(c, 'b', '1')).status).toBe(200);
  });

  it('says how many are left when the site has fewer than the visitor', async () => {
    await ask(c, 'a', '1'); await ask(c, 'b', '1');
    expect(await status(c, 'd')).toMatchObject({ enabled: true, free: { left: 1 } });
  });

  it('a refused question doesn’t use up the site’s', async () => {
    await ask(c, 'a', '1'); await ask(c, 'a', '2');
    for (const turn of ['3', '4', '5']) expect(await ask(c, 'a', turn)).toMatchObject(FREE_LIMIT);
    expect((await ask(c, 'b', '1')).status).toBe(200);
  });

  it('visitors with their own key neither count nor are stopped', async () => {
    for (let i = 0; i < 5; i++) expect((await ask(c, 'z', String(i), own)).status).toBe(200);
    for (const client of ['a', 'b', 'c']) expect((await ask(c, client, '1')).status).toBe(200);
    expect(await ask(c, 'd', '1')).toMatchObject(FREE_LIMIT);
    expect((await ask(c, 'd', '1', own)).status).toBe(200);
  });

  it('simultaneous visitors can’t go over it', async () => {
    const r = await Promise.all(Array.from({ length: 8 }, (_, i) => ask(c, `v${i}`, '1')));
    expect(r.filter(x => x.status === 200)).toHaveLength(3);
    expect(modelCalls).toBe(3);
  });

  it('resets at midnight UTC', async () => {
    for (const client of ['a', 'b', 'c']) await ask(c, client, '1');
    expect(await ask(c, 'd', '1')).toMatchObject(FREE_LIMIT);
    now += DAY;
    expect((await ask(c, 'd', '1')).status).toBe(200);
  });
});

it('the site-wide cap survives a restart when counts are in Redis', async () => {
  const c = config({ LLM_FREE_TURNS: '2', LLM_FREE_SITE_PER_DAY: '1' });
  expect((await ask(c, 'a', '1')).status).toBe(200);
  resetLimits();
  expect(await ask(c, 'b', '1')).toMatchObject(FREE_LIMIT);
});
