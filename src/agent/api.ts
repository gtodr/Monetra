import { ATTACHMENT_LIMITS, type AttachmentInput, type AttachmentReply } from '../../shared/attachments';
/* Monetra — the browser's calls to /api/coach */
import { TURN_HEADER } from '../../shared/own-key';
import { ownKeyHeaders } from './own-key';
import type { CoachError, CoachErrorType, CoachMessage, CoachReply, CoachStatus } from '../../shared/coach-api';

export type FailReason = CoachErrorType | 'network' | 'loop';

export class CoachApiError extends Error {
  constructor(readonly reason: FailReason, message: string) { super(message); }
}

const ENDPOINT = '/api/coach';
const ACCESS_HEADER = 'x-coach-access';
const ACCESS_KEY = 'monetra-access-code';

/** #29: the access code from a shared link (?access=…), kept for this browser and taken out of the address bar */
function accessCode(): string | null {
  try {
    const url = new URL(location.href), given = url.searchParams.get('access');
    if (given) {
      localStorage.setItem(ACCESS_KEY, given);
      url.searchParams.delete('access');
      history.replaceState(history.state, '', url);
      return given;
    }
    return localStorage.getItem(ACCESS_KEY);
  } catch {
    return null;
  }
}
const requestHeaders = (turn?: string): Record<string, string> => {
  const c = accessCode();
  return { ...(c && { [ACCESS_HEADER]: c }), ...ownKeyHeaders(), ...(turn && { [TURN_HEADER]: turn }) };
};
const OFF: CoachStatus = { enabled: false, model: null, maxToolRounds: 6 };

/** Asked once when the page opens: a missing endpoint or key both count as "off" */
export async function getStatus(): Promise<CoachStatus> {
  try {
    const r = await fetch(ENDPOINT, { headers: requestHeaders(), signal: AbortSignal.timeout(5_000) });
    if (!r.ok) return OFF;
    const s = await r.json() as CoachStatus;
    return { ...OFF, ...s };
  } catch {
    return OFF;
  }
}

/** Send one turn. The server times out at 45 seconds, so wait a little longer here */
export async function callCoach(messages: CoachMessage[], turn?: string, timeoutMs = 60_000): Promise<CoachReply> {
  let r: Response;
  try {
    r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...requestHeaders(turn) },
      body: JSON.stringify({ messages }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof DOMException && e.name === 'TimeoutError';
    throw new CoachApiError(timeout ? 'timeout' : 'network', String(e));
  }
  const body = await r.json().catch(() => null) as CoachReply | CoachError | null;
  if (!r.ok || !body || 'error' in body) {
    const err = body && 'error' in body ? body.error : null;
    throw new CoachApiError(err?.type ?? 'upstream', err?.message ?? `HTTP ${r.status}`);
  }
  return body;
}

/** Files are sent only when the user submits the composer, through the same authenticated API. */
export async function extractAttachment(input: AttachmentInput, turn?: string): Promise<AttachmentReply> {
  const body = JSON.stringify(input);
  if (new TextEncoder().encode(body).length > ATTACHMENT_LIMITS.bodyBytes) throw new CoachApiError('bad_request', 'This document is too large to analyze. Try fewer pages or a smaller image.');
  let r: Response;
  try {
    r = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json', ...requestHeaders(turn) }, body, signal: AbortSignal.timeout(65_000) });
  } catch { throw new CoachApiError('network', 'The document could not reach the AI coach. Please try again.'); }
  const result = await r.json().catch(() => null) as AttachmentReply | CoachError | null;
  if (!r.ok || !result || 'error' in result || !('report' in result)) {
    const error = result && 'error' in result ? result.error : null;
    throw new CoachApiError(error?.type ?? 'upstream', error?.message ?? 'Document analysis failed. Please try again.');
  }
  return result;
}
