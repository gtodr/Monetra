/* Monetra — how much /api/coach has been used: per minute, per day, and free questions (ARCHITECTURE 3.11)
 * With KV_REST_API_URL and KV_REST_API_TOKEN set (the names Vercel's Upstash Redis integration uses), the counts live in
 * Redis: they survive restarts and every serverless instance shares them. Without them they live in memory, for local use.
 *
 * Every limit is taken by adding one first and looking at the result, never by reading first, so simultaneous requests
 * can't share the last place. A place taken beyond the limit is given back. If Redis can't be used, calls throw UsageError
 * and the caller must refuse, not let the request through.
 */
import { createHmac } from 'node:crypto';
import type { CoachConfig } from './config.ts';

export class UsageError extends Error {}

const MINUTE = 60, DAY = 24 * 3600;
const TIMEOUT_MS = 2_000;
const MAX_KEYS = 50_000;   // in memory only: drop the oldest counts beyond this

/** Counters that expire by themselves. add() answers each counter's new value; get() answers 0 for a missing one */
interface Counters {
  add(items: { key: string; by: number; ttl: number }[], now: number): Promise<number[]>;
  get(keys: string[], now: number): Promise<number[]>;
}

class MemoryCounters implements Counters {
  private readonly data = new Map<string, { n: number; until: number }>();

  private read(key: string, now: number) {
    const e = this.data.get(key);
    if (e && e.until <= now) { this.data.delete(key); return undefined; }
    return e;
  }
  async add(items: { key: string; by: number; ttl: number }[], now: number) {
    return items.map(({ key, by, ttl }) => {
      const e = this.read(key, now) ?? { n: 0, until: now + ttl * 1000 };
      e.n += by;
      this.data.set(key, e);
      if (this.data.size > MAX_KEYS) this.data.delete(this.data.keys().next().value!);
      return e.n;
    });
  }
  async get(keys: string[], now: number) { return keys.map(k => this.read(k, now)?.n ?? 0); }
}

class RedisCounters implements Counters {
  constructor(private readonly url: string, private readonly token: string) {}

  private async run(commands: (string | number)[][]): Promise<unknown[]> {
    let out: unknown, status: number;
    try {
      const r = await fetch(`${this.url.replace(/\/+$/, '')}/multi-exec`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commands),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = r.status;
      if (r.ok) out = await r.json();
    } catch (e) {
      // The name only: a network error's text could carry the address or token
      throw new UsageError(`Redis request failed (${e instanceof Error ? e.name : 'unknown'})`);
    }
    if (!Array.isArray(out) || out.length !== commands.length || out.some(x => !x || typeof x !== 'object' || !('result' in x))) throw new UsageError(`Redis refused the request (${status})`);
    return out.map(x => (x as { result: unknown }).result);
  }
  async add(items: { key: string; by: number; ttl: number }[]) {
    // EXPIRE NX: the first count starts the clock and later ones don't extend it
    const out = await this.run(items.flatMap(({ key, by, ttl }) => [['INCRBY', key, by], ['EXPIRE', key, ttl, 'NX']]));
    return items.map((_, i) => number(out[i * 2]));
  }
  async get(keys: string[]) { return (await this.run([['MGET', ...keys]]) as unknown[][])[0].map(v => (v == null ? 0 : number(v))); }
}
function number(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError('Redis answered something that isn’t a count');
  return n;
}

export type Taken = { ok: true } | { ok: false; reason: 'free_limit' } | { ok: false; reason: 'day' | 'minute'; retryAfter: number };

export class Usage {
  private readonly counters: Counters;
  private readonly c: CoachConfig;

  constructor(c: CoachConfig) {
    this.c = c;
    this.counters = c.redis ? new RedisCounters(c.redis.url, c.redis.token) : new MemoryCounters();
  }

  /** Visitors are counted under a keyed hash: an address can't be read from it, or found by hashing every address */
  private who(client: string) {
    return createHmac('sha256', this.c.redis?.token ?? 'memory').update(client).digest('base64url').slice(0, 22);
  }
  private keys(client: string, now: number) {
    const day = new Date(now).toISOString().slice(0, 10), who = this.who(client);
    return {
      free: `free:${day}:${who}`, site: `free:${day}:site`, total: `calls:${day}`,
      minute: (own: boolean) => `${own ? 'own' : 'min'}:${Math.floor(now / 1000 / MINUTE)}:${who}`,
      turn: (id: string) => `turn:${day}:${who}:${createHmac('sha256', 'turn').update(id).digest('base64url').slice(0, 22)}`,
    };
  }

  /** Free questions this visitor can still ask today: their own allowance, or the site's when that is less */
  async left(client: string, now = Date.now()): Promise<number> {
    const k = this.keys(client, now), { freeTurns, freeSite } = this.c;
    const [mine, site] = await this.counters.get([k.free, k.site], now);
    return Math.max(0, Math.min((freeTurns ?? Infinity) - mine, (freeSite ?? Infinity) - site));
  }

  /** Count one model call, or say why it can't be made. Without a turn id, every call is a question of its own */
  async take(client: string, o: { own: boolean; turn?: string | null; callsPerTurn: number }, now = Date.now()): Promise<Taken> {
    const k = this.keys(client, now), c = this.c;
    const [calls, total] = await this.counters.add([{ key: k.minute(o.own), by: 1, ttl: 2 * MINUTE }, ...(o.own ? [] : [{ key: k.total, by: 1, ttl: DAY + 3600 }])], now);
    const refuse = async (r: Taken) => { if (!o.own) await this.counters.add([{ key: k.total, by: -1, ttl: DAY + 3600 }], now); return r; };

    if (calls > c.ratePerMinute) return refuse({ ok: false, reason: 'minute', retryAfter: MINUTE - Math.floor(now / 1000) % MINUTE });
    if (o.own) return { ok: true };
    if (total > c.ratePerDay) return refuse({ ok: false, reason: 'day', retryAfter: DAY - Math.floor(now / 1000) % DAY });
    if (c.freeTurns != null || c.freeSite != null) {
      if (!await this.takeFree(k, o, now)) return refuse({ ok: false, reason: 'free_limit' });
    }
    return { ok: true };
  }

  private async takeFree(k: ReturnType<Usage['keys']>, o: { turn?: string | null; callsPerTurn: number }, now: number): Promise<boolean> {
    const ttl = DAY + 3600, { freeTurns, freeSite } = this.c;
    const turn = o.turn ? k.turn(o.turn) : null;
    if (turn) {
      const [n] = await this.counters.add([{ key: turn, by: 1, ttl }], now);
      if (n > 1) return n <= o.callsPerTurn;   // a question already counted
    }
    const [mine, site] = await this.counters.add([{ key: k.free, by: 1, ttl }, { key: k.site, by: 1, ttl }], now);
    if (mine <= (freeTurns ?? Infinity) && site <= (freeSite ?? Infinity)) return true;
    // Give the places back. The turn is marked as spent, so repeating a refused id doesn't get through as "already counted"
    await this.counters.add([{ key: k.free, by: -1, ttl }, { key: k.site, by: -1, ttl }, ...(turn ? [{ key: turn, by: o.callsPerTurn, ttl }] : [])], now);
    return false;
  }
}
