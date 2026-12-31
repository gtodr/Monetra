/* Monetra — connecting the visitor's OpenRouter account. The key stays in a cookie that scripts can't read (server/connect.ts) */
const ENDPOINT = '/api/connect', DRAFT = 'monetra-connect-draft';

export type ConnectOutcome = 'ok' | 'declined' | 'failed';

/** Leave for OpenRouter's sign-in page. False when it couldn't start; `draft` is put back in the message box on return */
export async function connect(draft = ''): Promise<boolean> {
  try {
    const r = await fetch(ENDPOINT, { method: 'POST', signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return false;
    const { url } = await r.json() as { url: string };
    try { sessionStorage.setItem(DRAFT, draft); } catch { /* the question has to be typed again */ }
    // Coming back with the Back button may restore the page as it was, waiting for an answer: start it afresh
    addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
    location.assign(url);
    return true;
  } catch { return false; }
}

export async function disconnect(): Promise<boolean> {
  try { return (await fetch(ENDPOINT, { method: 'DELETE', signal: AbortSignal.timeout(10_000) })).ok; } catch { return false; }
}

/** After OpenRouter sends the visitor back: the outcome, taken out of the address bar, and the draft. Null on an ordinary visit */
export function returned(): { outcome: ConnectOutcome; draft: string } | null {
  if (typeof location === 'undefined') return null;   // tests without a page
  const url = new URL(location.href), outcome = url.searchParams.get('connect');
  if (outcome !== 'ok' && outcome !== 'declined' && outcome !== 'failed') return null;
  url.searchParams.delete('connect');
  history.replaceState(history.state, '', url);
  let draft = '';
  try { draft = sessionStorage.getItem(DRAFT) ?? ''; sessionStorage.removeItem(DRAFT); } catch { /* no draft */ }
  return { outcome, draft };
}
