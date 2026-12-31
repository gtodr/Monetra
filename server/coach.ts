/* Monetra — /api/coach: validates the conversation, adds the fixed system prompt and tool definitions, and forwards it to the model provider
 * Requests carry only model, max_tokens, system, messages and tools (plus thinking when LLM_THINKING is set), which all three providers accept.
 * The server stores nothing and tools run in the browser (D-05). Framework-independent: called by vite-plugin.ts in development and api/coach.ts when deployed.
 */
import Anthropic from '@anthropic-ai/sdk';
import { ATTACHMENT_LIMITS, type AttachmentInput, type AttachmentReply } from '../shared/attachments.ts';
import { extractionParams, parseAttachmentRequest, parseExtractedReport } from './attachments.ts';
import { LIMITS, type CoachError, type CoachErrorType, type CoachMessage, type CoachReply, type CoachStatus } from '../shared/coach-api.ts';
import { modelTools } from '../shared/tools.ts';
import { isConfigured, type CoachConfig } from './config.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import { Player, Recorder, readRecording } from './replay.ts';
import { RequestError, cleanReply, parseCoachRequest } from './validate.ts';
import { accessOk } from './guard.ts';
import { Usage, UsageError } from './usage.ts';
import { OWN_PROVIDERS, parseOwnKey } from '../shared/own-key.ts';

const MAX_TOKENS = 8192;        // answers are short, but some models count thinking here too, so leave room
const THINKING_BUDGET = 4096;   // used when LLM_THINKING=on; DeepSeek ignores this value
const TIMEOUT_MS = 45_000;

export interface CoachResponse { status: number; body: CoachReply | CoachError | CoachStatus | AttachmentReply }
export type CreateMessage = (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;

let cached: { key: string; create: CreateMessage } | null = null;
function sdkCreate(c: CoachConfig): CreateMessage {
  const key = `${c.baseURL}|${c.apiKey}`;
  if (cached?.key !== key) {
    const client = new Anthropic({ apiKey: c.apiKey, baseURL: c.baseURL, timeout: TIMEOUT_MS, maxRetries: 1 });
    cached = { key, create: params => client.messages.create(params) };
  }
  return cached.create;
}

// The visitor's own key: a client for this request only, so the key isn't kept after the reply
const ownCreate = (c: CoachConfig): CreateMessage => params =>
  new Anthropic({ apiKey: c.apiKey, authToken: null, baseURL: c.baseURL, timeout: TIMEOUT_MS, maxRetries: 1 }).messages.create(params);

export function buildParams(messages: CoachMessage[], c: CoachConfig): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: c.model,
    max_tokens: MAX_TOKENS,
    system: SYSTEM_PROMPT,
    messages: messages as Anthropic.MessageParam[],
    tools: modelTools(),
    ...(c.thinking === 'on' && { thinking: { type: 'enabled', budget_tokens: THINKING_BUDGET } }),
    ...(c.thinking === 'off' && { thinking: { type: 'disabled' } }),
  };
}

// One recorder or player per file for the life of the server (#16)
let recorder: { file: string; r: Recorder } | null = null;
let player: { file: string; p: Player } | null = null;
function getRecorder(c: CoachConfig) {
  if (recorder?.file !== c.replayFile) recorder = { file: c.replayFile, r: new Recorder(c.replayFile, c.model ?? null) };
  return recorder.r;
}
function getPlayer(c: CoachConfig) {
  if (player?.file !== c.replayFile) player = { file: c.replayFile, p: new Player(readRecording(c.replayFile)) };
  return player.p;
}
/** Tests start each case from a fresh recorder and player */
export function resetReplay() { recorder = null; player = null; }

const fail = (status: number, type: CoachErrorType, message: string): CoachResponse => ({ status, body: { error: { type, message } } });

/** Who is asking (#29): the client address for the limits, the access code, the question's id and the visitor's own key */
export interface RequestMeta { client?: string; access?: string | null; now?: number; turn?: string | null; ownKey?: string | null; ownProvider?: string | null }

// One set of counts per settings for the life of the server instance; with Redis the instance itself remembers nothing
let usage: { key: string; u: Usage } | null = null;
function getUsage(c: CoachConfig): Usage {
  const key = JSON.stringify([c.redis, c.ratePerMinute, c.ratePerDay, c.freeTurns, c.freeSite]);
  if (usage?.key !== key) usage = { key, u: new Usage(c) };
  return usage.u;
}
/** Tests start each case with fresh counts */
export function resetLimits() { usage = null; }

// Specific errors first, then general ones; messages returned to the page never contain the key
function upstreamError(e: unknown, ownKey?: string): CoachResponse {
  // The visitor's own key was refused or has no credit (DeepSeek answers 402, Claude 400 with this wording): they can fix it
  if (ownKey && e instanceof Anthropic.APIError && (e.status === 401 || e.status === 402 || e.status === 403 || /credit balance|insufficient balance/i.test(e.message))) {
    return fail(502, 'own_key', 'The provider rejected this API key, or its account has no credit');
  }
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return fail(502, 'auth', 'The model provider rejected the API key');
  if (e instanceof Anthropic.RateLimitError) return fail(429, 'rate_limited', 'The model provider is limiting requests; try again shortly');
  if (e instanceof Anthropic.APIConnectionTimeoutError) return fail(504, 'timeout', 'The model provider took too long to answer');
  if (e instanceof Anthropic.APIConnectionError) return fail(502, 'upstream', 'Could not reach the model provider');
  if (e instanceof Anthropic.BadRequestError || e instanceof Anthropic.UnprocessableEntityError) return fail(502, 'bad_request', `The model provider rejected the request: ${ownKey ? e.message.replaceAll(ownKey, '[key]') : e.message}`);
  if (e instanceof Anthropic.APIError) return fail(502, 'upstream', `The model provider returned an error (${e.status ?? 'no status'})`);
  console.error('[coach]', e);
  return fail(500, 'upstream', 'Unexpected server error');
}

/** GET says whether a model is configured; POST forwards one turn. Only tests replace create */
export async function handleCoach(method: string, rawBody: string | undefined, server: CoachConfig, create?: CreateMessage, meta: RequestMeta = {}): Promise<CoachResponse> {
  // A visitor's own key replaces the server's provider for this request. Recording and replay keep to the server's own
  const own = meta.ownKey && !server.replay ? parseOwnKey(meta.ownProvider, meta.ownKey) : null;
  if (meta.ownKey && !server.replay && !own && method === 'POST') return fail(400, 'own_key', 'This doesn’t look like an API key for a supported provider');
  const c: CoachConfig = own ? { ...server, baseURL: OWN_PROVIDERS[own.provider].baseURL, model: OWN_PROVIDERS[own.provider].model, apiKey: own.key, thinking: undefined } : server;
  const allowed = !!own || accessOk(c.accessCode, meta.access);
  const free = !own && !!meta.client && (c.freeTurns ?? c.freeSite) != null;
  if (method === 'GET') {
    // #29: without the access code the page uses the rule-based coach, and nothing about the model is shown
    if (!allowed) return { status: 200, body: { enabled: false, model: null, maxToolRounds: c.maxToolRounds, replay: null, access: 'required' } };
    if (c.replay === 'replay') {
      // without a readable recording there is nothing to play: the page uses the rule-based coach
      const rec = recordingOf(c);
      return { status: 200, body: { enabled: !!rec, model: rec?.model ?? null, maxToolRounds: c.maxToolRounds, replay: 'replay' } };
    }
    if (own) return { status: 200, body: { enabled: true, model: c.model ?? null, maxToolRounds: c.maxToolRounds, replay: null, own: true } };
    if (free && isConfigured(c)) {
      const rest = { model: c.model ?? null, maxToolRounds: c.maxToolRounds, replay: c.replay ?? null };
      try {
        const left = await getUsage(c).left(meta.client!, meta.now);
        return { status: 200, body: { ...rest, enabled: left > 0, free: { limit: c.freeTurns ?? c.freeSite!, left } } };
      } catch (e) {
        if (!(e instanceof UsageError)) throw e;
        console.warn(`[coach] usage counts unavailable, AI off: ${e.message}`);
        return { status: 200, body: { ...rest, enabled: false } };
      }
    }
    return { status: 200, body: { enabled: isConfigured(c), model: isConfigured(c) ? c.model ?? null : null, maxToolRounds: c.maxToolRounds, replay: c.replay ?? null } };
  }
  if (method !== 'POST') return fail(405, 'bad_request', 'Use GET or POST');
  if (!allowed) return fail(401, 'forbidden', 'The access code is missing or wrong');
  if (!isConfigured(c)) return fail(503, 'not_configured', 'Set LLM_API_KEY and LLM_MODEL to turn on the AI coach');
  if (!rawBody) return fail(400, 'bad_request', 'Empty body');
  if (new TextEncoder().encode(rawBody).length > ATTACHMENT_LIMITS.bodyBytes) return fail(413, 'bad_request', `Body is larger than ${ATTACHMENT_LIMITS.bodyBytes} bytes`);

  let messages: CoachMessage[] = [], attachment: AttachmentInput | null = null;
  try {
    const input = JSON.parse(rawBody);
    if (input?.purpose === 'attachment') attachment = parseAttachmentRequest(input);
    else {
      if (new TextEncoder().encode(rawBody).length > LIMITS.bodyBytes) return fail(413, 'bad_request', `Body is larger than ${LIMITS.bodyBytes} bytes`);
      messages = parseCoachRequest(input);
    }
  } catch (e) {
    if (e instanceof RequestError || e instanceof SyntaxError) return fail(400, 'bad_request', e.message);
    throw e;
  }

  if (c.replay === 'replay') return attachment ? fail(503, 'not_configured', 'Attachment analysis needs a live AI model') : playBack(messages, c);

  // #29: count only requests that would reach the provider; a replay costs nothing. Both entry points (api/coach.ts,
  // vite-plugin.ts) always say who the client is; direct calls without one (tests, evaluation) aren't counted.
  if (meta.client) {
    // One question: the tool rounds, the last answer, a rewrite with its own tool calls, and up to three attached files
    const taken = await getUsage(c).take(meta.client, { own: !!own, turn: meta.turn, callsPerTurn: c.maxToolRounds + 6 }, meta.now).catch(e => {
      if (e instanceof UsageError) return e;
      throw e;
    });
    if (taken instanceof UsageError) {
      // Without counts, calls on the server's key would be unlimited: refuse them. A visitor's own key costs the server nothing
      console.warn(`[coach] usage counts unavailable: ${taken.message}`);
      if (!own) return fail(503, 'upstream', 'The AI coach is unavailable right now; the rule-based coach still works');
    } else if ('reason' in taken) {
      console.warn(`[coach] limited (${taken.reason})`);
      if (taken.reason === 'free_limit') return fail(429, 'free_limit', 'The free AI questions for today are used up. Add your own API key to keep going.');
      return fail(429, 'rate_limited', !('retryAfter' in taken) || taken.reason === 'day'
        ? 'The AI coach has reached today’s limit; the rule-based coach still works'
        : `Too many requests; try again in ${taken.retryAfter} seconds`);
    }
  }

  const t0 = Date.now();
  try {
    const res = await (create ?? (own ? ownCreate(c) : sdkCreate(c)))(attachment ? extractionParams(attachment, c.model) : buildParams(messages, c));
    if (attachment) {
      try {
        if (res.stop_reason === 'max_tokens') throw new Error('Truncated extraction');
        const text = res.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('');
        return { status: 200, body: { report: parseExtractedReport(attachment.name, text) } };
      } catch { return fail(502, 'upstream', 'Could not read reliable financial data from this document. Try a clearer image or a shorter document.'); }
    }
    const content = cleanReply(res.content);
    const tools = content.flatMap(b => (b.type === 'tool_use' ? [b.name] : []));
    const cacheRead = res.usage?.cache_read_input_tokens, cacheWrite = res.usage?.cache_creation_input_tokens;
    console.info(`[coach] ${res.model} ${Date.now() - t0}ms in=${res.usage?.input_tokens}${cacheRead ? ` cached=${cacheRead}` : ''} out=${res.usage?.output_tokens} stop=${res.stop_reason}${tools.length ? ` tools=${tools.join(',')}` : ''}`);
    const reply: CoachReply = {
      content,
      stop_reason: res.stop_reason,
      model: res.model,
      usage: {
        input_tokens: res.usage?.input_tokens ?? 0, output_tokens: res.usage?.output_tokens ?? 0,
        // #88: passed on only when the provider reports them
        ...(cacheRead != null && { cache_read_input_tokens: cacheRead }),
        ...(cacheWrite != null && { cache_creation_input_tokens: cacheWrite }),
      },
    };
    if (c.replay === 'record') {
      const r = getRecorder(c);
      r.add(messages, reply);
      console.info(`[coach] recorded turn ${r.size} to ${c.replayFile}`);
    }
    return { status: 200, body: reply };
  } catch (e) {
    const r = upstreamError(e, own?.key);
    const { type, message } = (r.body as CoachError).error;
    // Log the provider's reason too (e.g. an unknown model name); it never contains the key
    console.warn(`[coach] ${c.model} ${Date.now() - t0}ms failed: ${type} — ${message.slice(0, 300)}`);
    return r;
  }
}

function recordingOf(c: CoachConfig) {
  try { return getPlayer(c).recording; } catch { return null; }
}

// Replay: answer from the recording; a missing or broken file, or running out of replies, fails like an unavailable provider
function playBack(messages: CoachMessage[], c: CoachConfig): CoachResponse {
  let p: Player;
  try {
    p = getPlayer(c);
  } catch (e) {
    console.warn(`[coach] replay: can't read ${c.replayFile}: ${e instanceof Error ? e.message : e}`);
    return fail(503, 'not_configured', `No recording to play (${c.replayFile})`);
  }
  const r = p.play(messages);
  if (!r) {
    console.warn('[coach] replay: the recording has no more replies');
    return fail(502, 'upstream', 'The recording has no more replies');
  }
  console.info(`[coach] replay turn ${r.index + 1}/${p.recording.turns.length}${r.matched ? '' : ' (not the recorded request: played the next reply in order)'}`);
  return { status: 200, body: r.reply };
}
