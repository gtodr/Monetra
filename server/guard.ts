/* Who may call /api/coach (#29; ARCHITECTURE 3.11).
 * - Access code: when LLM_ACCESS_CODE is set, every request has to carry it in the x-coach-access header. Without it
 *   GET says the AI coach is off (the page uses the rule-based coach) and POST is refused, so a public link can't
 *   spend the provider budget. The comparison takes the same time whatever the input.
 * How often is counted in server/usage.ts.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { OWN_KEY_HEADER, OWN_PROVIDER_HEADER, TURN_HEADER } from '../shared/own-key.ts';

export const ACCESS_HEADER = 'x-coach-access';

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** No code configured: open. Otherwise the given code has to match exactly. */
export function accessOk(code: string | undefined, given: string | null | undefined): boolean {
  if (!code) return true;
  if (!given) return false;
  return timingSafeEqual(digest(code), digest(given.trim()));
}

/** What both entry points read from a request (api/coach.ts, vite-plugin.ts) */
export function metaOf(headers: { get(name: string): string | null }, socket?: string | null) {
  return {
    client: clientOf(headers, socket), access: headers.get(ACCESS_HEADER), turn: headers.get(TURN_HEADER)?.slice(0, 64) || null,
    ownKey: headers.get(OWN_KEY_HEADER), ownProvider: headers.get(OWN_PROVIDER_HEADER),
  };
}

/** The client address: the first entry of x-forwarded-for (set by Vercel), else x-real-ip, else the socket's */
export function clientOf(headers: { get(name: string): string | null }, socket?: string | null): string {
  const fwd = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return fwd || headers.get('x-real-ip')?.trim() || socket || 'unknown';
}
