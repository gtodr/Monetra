/* Monetra — model provider settings, all read from environment variables (ARCHITECTURE 2.7)
 * Locally they live in .env.local (not committed), when deployed on the hosting platform. Switching providers only changes the values read here.
 */

export interface CoachConfig {
  baseURL: string | undefined;
  apiKey: string | undefined;
  model: string | undefined;
  /** on: send thinking enabled; off: send thinking disabled; unset: leave the thinking field out */
  thinking: 'on' | 'off' | undefined;
  /** Most rounds the browser's tool loop may take */
  maxToolRounds: number;
  /** LLM_REPLAY (#16): record the model's replies to a file, or play them back without calling the provider */
  replay: 'record' | 'replay' | undefined;
  /** LLM_REPLAY_FILE: where the recording lives (default recordings/demo.json) */
  replayFile: string;
  /** LLM_ACCESS_CODE (#29): when set, requests must carry it (server/guard.ts) */
  accessCode: string | undefined;
  /** LLM_RATE_PER_MIN: model calls per client per minute (default 30) */
  ratePerMinute: number;
  /** LLM_RATE_PER_DAY: model calls per day for the whole server (default 1000) */
  ratePerDay: number;
  /** LLM_FREE_TURNS: questions per visitor per day on the server's key; undefined: no limit. The visitor's own key isn't limited */
  freeTurns: number | undefined;
  /** LLM_FREE_SITE_PER_DAY: free questions per day for all visitors together; undefined: no limit */
  freeSite: number | undefined;
  /** KV_REST_API_URL, KV_REST_API_TOKEN: Redis for the usage counts (server/usage.ts); undefined: counts in memory */
  redis: { url: string; token: string } | undefined;
  /** Encrypts the visitor's cookie (server/connect.ts): COACH_SECRET, or else LLM_API_KEY; undefined: connecting is off */
  secret: string | undefined;
}

import { DEFAULT_RECORDING } from './replay.ts';

type Env = Record<string, string | undefined>;

export function readConfig(env: Env): CoachConfig {
  const v = (k: string) => env[k]?.trim() || undefined;
  const thinking = v('LLM_THINKING')?.toLowerCase();
  const rounds = Number(v('LLM_MAX_TOOL_ROUNDS'));
  const replay = v('LLM_REPLAY')?.toLowerCase();
  const count = (k: string) => { const n = Number(v(k) ?? NaN); return Number.isInteger(n) && n >= 0 ? n : undefined; };
  const url = v('KV_REST_API_URL'), token = v('KV_REST_API_TOKEN');
  const int = (k: string, def: number, max: number) => { const n = Number(v(k)); return Number.isInteger(n) && n >= 1 && n <= max ? n : def; };
  return {
    baseURL: v('LLM_BASE_URL'),
    apiKey: v('LLM_API_KEY'),
    model: v('LLM_MODEL'),
    thinking: thinking === 'on' || thinking === 'off' ? thinking : undefined,
    maxToolRounds: Number.isInteger(rounds) && rounds >= 1 && rounds <= 12 ? rounds : 6,
    replay: replay === 'record' || replay === 'replay' ? replay : undefined,
    replayFile: v('LLM_REPLAY_FILE') ?? DEFAULT_RECORDING,
    accessCode: v('LLM_ACCESS_CODE'),
    ratePerMinute: int('LLM_RATE_PER_MIN', 30, 600),
    ratePerDay: int('LLM_RATE_PER_DAY', 1000, 100_000),
    freeTurns: count('LLM_FREE_TURNS'),
    freeSite: count('LLM_FREE_SITE_PER_DAY'),
    redis: url && token ? { url, token } : undefined,
    secret: v('COACH_SECRET') ?? v('LLM_API_KEY'),
  };
}

/** A public deployment limits free questions unless it says otherwise; locally there is no limit */
export const deployedConfig = (env: Env) => readConfig({ LLM_FREE_TURNS: '5', LLM_FREE_SITE_PER_DAY: '100', ...env });

// Playing a recording needs no key: nothing is sent to a provider
export const isConfigured = (c: CoachConfig) => c.replay === 'replay' || !!(c.apiKey && c.model);
