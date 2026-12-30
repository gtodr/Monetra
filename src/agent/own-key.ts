/* Monetra — the visitor's own API key, kept in sessionStorage: gone when the tab closes, never in the saved demo state */
import { OWN_KEY_HEADER, OWN_PROVIDER_HEADER, parseOwnKey, type OwnKey } from '../../shared/own-key';

const KEY = 'monetra-own-key';

export const OwnKeyStore = {
  get(): OwnKey | null {
    try {
      const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
      return v && parseOwnKey(v.provider, v.key);
    } catch { return null; }
  },
  /** False when it can't be a key, or the browser blocks storage */
  set(provider: unknown, key: unknown): boolean {
    const own = parseOwnKey(provider, key);
    if (!own) return false;
    try { sessionStorage.setItem(KEY, JSON.stringify(own)); return true; } catch { return false; }
  },
  clear() { try { sessionStorage.removeItem(KEY); } catch { /* nothing stored */ } },
};

export function ownKeyHeaders(): Record<string, string> {
  const own = OwnKeyStore.get();
  return own ? { [OWN_KEY_HEADER]: own.key, [OWN_PROVIDER_HEADER]: own.provider } : {};
}
