/* Monetra — the tool loop for one turn (ARCHITECTURE 2.2)
 * Send the conversation → run any tools the model calls and send results back → until the model writes an answer, at most maxRounds rounds.
 * Amounts in the answer must appear in this turn's tool results or the user's message; if not, the model rewrites once, and if it still fails the text is withheld.
 * No UI or state here: the model call and tool execution are passed in by the caller, so tests run it with a fake model.
 * The conversation is append-only; nothing already sent to the model is changed (some models verify the history before a thinking block).
 */
import type { CoachMessage, CoachReply, ToolResultBlock, UserBlock } from '../../shared/coach-api';
import { numbersIn, numbersInText, unverified } from './numbers';
import type { Card, ToolOutcome } from './tools';

export interface Executed {
  /** Result text sent back to the model */
  content: string;
  isError: boolean;
  outcome?: ToolOutcome;
}

export interface LoopDeps {
  call(messages: CoachMessage[]): Promise<CoachReply>;
  exec(name: string, input: unknown): Executed;
}

export interface TurnResult {
  /** The full conversation after this turn, for the caller to store */
  messages: CoachMessage[];
  /** The model's final answer; empty when withheld */
  text: string;
  verdict: 'ok' | 'rewritten' | 'withheld';
  /** Tools run this turn, in order */
  outcomes: ToolOutcome[];
  /** Amounts that failed the last check */
  unknown: string[];
}

export class LoopError extends Error {}

// Notes for the model: these aren't UI copy, so they don't live in en.js
export const APP = {
  limit: 'Error: tool limit reached for this reply. Answer the user now with what you already have.',
  recheck: (bad: string[]) => `[app] Number check: ${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not in this turn’s tool results, so the reply wasn’t shown. Rewrite it using only amounts from tool results (call a tool if you need one), or leave the amounts out.`,
  withheld: '[app] Your last reply wasn’t shown to the user: it still had amounts that aren’t in the tool results.',
};

/** Append user-side content; merge into the last message if it is already the user's, so roles keep alternating (Qwen requires it) */
export function appendUser(messages: CoachMessage[], blocks: UserBlock[]): CoachMessage[] {
  const last = messages[messages.length - 1];
  if (last && last.role === 'user') {
    return [...messages.slice(0, -1), { role: 'user', content: [...last.content, ...blocks] }];
  }
  return [...messages, { role: 'user', content: blocks }];
}

/** When the conversation is too long, cut from the front at a point where the user spoke (it can't start with a tool result) */
export function trimHistory(messages: CoachMessage[], maxMessages: number, maxChars: number): CoachMessage[] {
  const size = (m: CoachMessage[]) => JSON.stringify(m).length;
  let out = messages;
  while (out.length > maxMessages || size(out) > maxChars) {
    const next = out.findIndex((m, i) => i > 0 && m.role === 'user' && m.content.every(b => b.type === 'text'));
    if (next < 0) break;
    out = out.slice(next);
  }
  return out;
}

/** Leave out the thinking of earlier turns: Claude ties it to the exact history it came from, which trimming changes */
export function withoutThinking(messages: CoachMessage[]): CoachMessage[] {
  return messages.map(m => {
    if (m.role === 'user') return m;
    const content = m.content.filter(b => b.type !== 'thinking' && b.type !== 'redacted_thinking');
    return { role: 'assistant', content: content.length ? content : [{ type: 'text', text: '(no reply)' }] };
  });
}

/** Keep only what was said, for handing a conversation to another provider: thinking and tool calls belong to the one that wrote them */
export function textOnly(messages: CoachMessage[]): CoachMessage[] {
  const out: CoachMessage[] = [];
  for (const m of messages) {
    const content = m.content.filter(b => b.type === 'text'), last = out[out.length - 1];
    if (!content.length) continue;
    if (last?.role === m.role) last.content = [...last.content, ...content] as typeof last.content;
    else out.push({ role: m.role, content } as CoachMessage);
  }
  return out;
}

const textOf = (r: CoachReply) => r.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n\n').trim();

export async function runTurn(history: CoachMessage[], user: UserBlock[], deps: LoopDeps, maxRounds = 6): Promise<TurnResult> {
  let messages = appendUser(history, user);
  const sources = numbersInText(user.map(b => (b.type === 'text' ? b.text : '')));
  const outcomes: ToolOutcome[] = [];
  let rounds = 0, rewrote = false, overLimit = false;
  // Text the user will see: models often write the answer next to a tool call, not only in the last message
  let shown: string[] = [];

  for (;;) {
    const reply = await deps.call(messages);
    // An empty answer still takes a slot, or the next turn would have two user messages in a row
    messages = [...messages, { role: 'assistant', content: reply.content.length ? reply.content : [{ type: 'text', text: '(no reply)' }] }];
    const said = textOf(reply);
    if (said) shown.push(said);
    const uses = reply.content.filter(b => b.type === 'tool_use');

    if (uses.length) {
      rounds++;
      if (rounds > maxRounds) {
        if (overLimit) throw new LoopError(`still calling tools after ${maxRounds} rounds`);
        overLimit = true;
      }
      // Several tool calls in one reply: their results go back in a single user message
      const results: ToolResultBlock[] = uses.map(u => {
        if (overLimit) return { type: 'tool_result', tool_use_id: u.id, content: APP.limit, is_error: true };
        const r = deps.exec(u.name, u.input);
        if (r.outcome) {
          outcomes.push(r.outcome);
          numbersIn(r.outcome.result, sources);
        }
        return { type: 'tool_result', tool_use_id: u.id, content: r.content, ...(r.isError && { is_error: true }) };
      });
      messages = appendUser(messages, results);
      // A question with its answers attached ends the turn: asking the model again only repeats the question.
      // The conversation then ends with the tool result, and the user's pick joins that message next turn.
      const asked = said && uses.length === 1 && uses[0].name === 'offer_choices' && !results[0].is_error;
      if (!asked) continue;
    }

    const text = shown.join('\n\n');
    // Option buttons and confirmation card titles are also written by the model, so check them too
    const bad = unverified([text, ...modelTexts(outcomes)], sources);
    if (!bad.length) return { messages, text, verdict: rewrote ? 'rewritten' : 'ok', outcomes, unknown: [] };
    scrub(outcomes, sources);
    if (!rewrote) {
      rewrote = true;
      shown = [];   // the rewrite replaces everything written so far this turn
      messages = appendUser(messages, [{ type: 'text', text: APP.recheck(bad) }]);
      continue;
    }
    messages = appendUser(messages, [{ type: 'text', text: APP.withheld }]);
    return { messages, text: '', verdict: 'withheld', outcomes, unknown: bad };
  }
}

const titleOf = (c: Card) => (typeof c.title === 'string' ? [c.title] : []);
const modelTexts = (outcomes: ToolOutcome[]) => outcomes.flatMap(o => [...(o.choices || []), ...(o.cards || []).flatMap(titleOf)]);

// Options that fail the check are dropped (the model can offer them again when rewriting); card titles fall back to the default
function scrub(outcomes: ToolOutcome[], sources: Set<number>) {
  for (const o of outcomes) {
    if (o.choices && unverified(o.choices, sources).length) delete o.choices;
    for (const c of o.cards || []) if (titleOf(c).length && unverified(titleOf(c), sources).length) delete c.title;
  }
}
