/* Monetra — request and reply types for /api/coach, shared by browser and server
 * Messages are a subset of the Anthropic Messages API: the server lets only the blocks below through and rejects the rest.
 * The system prompt and tool definitions are fixed on the server; the frontend sends only the conversation.
 */

/** One id per question, so the tool calls that answer it count as one free question */
export const TURN_HEADER = 'x-coach-turn';

export interface TextBlock { type: 'text'; text: string }
export interface ToolUseBlock { type: 'tool_use'; id: string; name: string; input: unknown }
/** DeepSeek ignores is_error, so errors are also written into the content text */
export interface ToolResultBlock { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
/** Thinking blocks are sent back unchanged (Qwen's signature is an empty string) */
export interface ThinkingBlock { type: 'thinking'; thinking: string; signature: string }
export interface RedactedThinkingBlock { type: 'redacted_thinking'; data: string }

export type UserBlock = TextBlock | ToolResultBlock;
export type AssistantBlock = TextBlock | ToolUseBlock | ThinkingBlock | RedactedThinkingBlock;
export type CoachMessage =
  | { role: 'user'; content: UserBlock[] }
  | { role: 'assistant'; content: AssistantBlock[] };

export interface CoachRequest { messages: CoachMessage[] }

export interface CoachReply {
  content: AssistantBlock[];
  stop_reason: string | null;
  model: string;
  /** #88: cache hits and writes, when the provider reports them (Qwen's context cache, DeepSeek's automatic cache).
   * Anthropic-style counts: input_tokens leaves out the cached part. */
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

export type CoachErrorType = 'not_configured' | 'forbidden' | 'bad_request' | 'auth' | 'own_key' | 'free_limit' | 'rate_limited' | 'timeout' | 'upstream';
export interface CoachError { error: { type: CoachErrorType; message: string } }

/** GET /api/coach: tells the page whether free text goes to the model or the rule-based flow */
export interface CoachStatus {
  enabled: boolean;
  model: string | null;
  /** Most rounds the browser's tool loop may take (LLM_MAX_TOOL_ROUNDS, default 6) */
  maxToolRounds: number;
  /** #16: 'replay' means replies come from a recorded run, and the page says so; 'record' means this run is being recorded */
  replay?: 'record' | 'replay' | null;
  /** #29: 'required' when the server needs an access code and this request didn't carry the right one */
  access?: 'required' | null;
  /** The visitor connected their own OpenRouter account, so the model above runs on it */
  own?: boolean;
  /** Free questions per visitor per day on the server's key, when limited (LLM_FREE_TURNS) */
  free?: { limit: number; left: number };
}

export const LIMITS = {
  bodyBytes: 200_000,   // size of one request
  messages: 80,         // messages in the conversation
  userText: 2_000,      // characters in one user input
  blockText: 20_000,    // other text blocks, thinking blocks and tool results
};
