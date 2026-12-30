/* Monetra — visitors can use their own API key; shared by browser and server
 * The browser sends the key with each request; the server forwards it to one of the providers below and never stores or logs it.
 * The provider address always comes from this list, never from the request, so the endpoint can't be pointed at another host.
 */
export const OWN_KEY_HEADER = 'x-coach-key';
export const OWN_PROVIDER_HEADER = 'x-coach-provider';
/** One id per question, so the tool calls that answer it count as one free question */
export const TURN_HEADER = 'x-coach-turn';

export const OWN_PROVIDERS = {
  deepseek: { label: 'DeepSeek', baseURL: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash', keysUrl: 'https://platform.deepseek.com/api_keys' },
  claude: { label: 'Claude', baseURL: 'https://api.anthropic.com', model: 'claude-opus-5-6', keysUrl: 'https://platform.claude.com/settings/keys' },
} as const;
export type OwnProvider = keyof typeof OWN_PROVIDERS;
export interface OwnKey { provider: OwnProvider; key: string }

/** Printable ASCII only: anything else can't be a key and couldn't be sent as a header */
export function parseOwnKey(provider: unknown, key: unknown): OwnKey | null {
  if (typeof provider !== 'string' || !Object.hasOwn(OWN_PROVIDERS, provider) || typeof key !== 'string') return null;
  const k = key.trim();
  return /^[\x21-\x7e]{8,300}$/.test(k) ? { provider: provider as OwnProvider, key: k } : null;
}
