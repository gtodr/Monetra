/* Monetra — the coach's tool definitions (ARCHITECTURE 2.5)
 * The only copy: the server sends them to the model, the frontend runs them by name (src/agent/tools.ts).
 * Inputs are written in zod; one definition gives the JSON schema for the model, the handler types and the runtime validation.
 * Levels (technical contract §3): auto reads and calculates; propose only posts a confirmation card, and nothing is written until the user taps it.
 * So none of these tools write data (readOnly). The MCP server exposes five of them (MCP_TOOL_NAMES below, ARCHITECTURE 2.9).
 * Changes to this file need a second reviewer (CODEOWNERS).
 */
import { z } from 'zod';

export type ToolLevel = 'auto' | 'propose';

interface ToolSpec<S extends z.ZodObject> {
  level: ToolLevel;
  description: string;
  input: S;
}
const tool = <S extends z.ZodObject>(spec: ToolSpec<S>) => spec;

const purchaseId = z.string().min(1).max(40).describe('A purchase id from list_purchases, e.g. "laptop"');
const priority = {
  most_urgent: purchaseId.optional().describe('The purchase the user said matters most; omit if they haven’t said'),
  rather_wait: z.boolean().optional().describe('True if the user would rather wait than save less or buy a cheaper option'),
};

// A change: one flat object, told apart by field. Models handle a flat shape more reliably than oneOf
const CHANGE_FIELDS = [
  'purchase_price', 'purchase_month', 'purchase_monthly_cost', 'purchase_name', 'purchase_flexible', 'add_purchase', 'remove_purchase',
  'education_target', 'retirement_age', 'monthly_saving', 'spending', 'debt_payment', 'emergency_fund_months',
] as const;
const NEEDS: Record<(typeof CHANGE_FIELDS)[number], string[]> = {
  purchase_price: ['purchase_id', 'amount'],
  purchase_month: ['purchase_id', 'month'],
  purchase_monthly_cost: ['purchase_id', 'amount'],
  // #84: purchase wishes and long-term goals
  purchase_name: ['purchase_id', 'name'],
  purchase_flexible: ['purchase_id', 'flexible'],
  add_purchase: ['name', 'amount'],
  remove_purchase: ['purchase_id'],
  education_target: ['amount'],
  retirement_age: ['age'],
  monthly_saving: ['goal', 'amount'],
  spending: ['spending_id', 'amount'],
  debt_payment: ['debt_id', 'amount'],
  emergency_fund_months: ['months'],
};
const change = z.object({
  field: z.enum(CHANGE_FIELDS).describe(
    'What to change: purchase_price (purchase_id, amount), purchase_month (purchase_id, month), '
    + 'purchase_monthly_cost (purchase_id, amount), purchase_name (purchase_id, name), '
    + 'purchase_flexible (purchase_id, flexible: true if the date can move), '
    + 'add_purchase (name, amount = price; optional month, monthly_cost; no month means any time is fine), '
    + 'remove_purchase (purchase_id), education_target (amount; 0 clears the goal), retirement_age (age), '
    + 'monthly_saving (goal, amount), spending (spending_id, amount), '
    + 'debt_payment (debt_id, amount), emergency_fund_months (months)',
  ),
  purchase_id: purchaseId.optional(),
  goal: z.enum(['emergency_fund', 'education', 'retirement']).optional().describe('Which monthly saving to change'),
  spending_id: z.string().min(1).max(40).optional().describe('An everyday spending id from get_financial_snapshot, e.g. "d3"'),
  debt_id: z.string().min(1).max(40).optional().describe('A debt id, e.g. "b1" (listed when a tool reports needs_info)'),
  amount: z.number().min(0).max(1_000_000).optional().describe('New amount in whole Canadian dollars'),
  month: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/).optional().describe('New month as YYYY-MM'),
  months: z.number().int().min(1).max(12).optional().describe('New emergency fund size in months of essential spending'),
  name: z.string().trim().min(1).max(40).optional().describe('Name of the purchase, in the user’s words, e.g. "Bike"'),
  flexible: z.boolean().optional().describe('True if the purchase date can move (any time is fine)'),
  monthly_cost: z.number().min(0).max(100_000).optional().describe('For add_purchase: monthly cost after buying, if any'),
  age: z.number().int().min(19).max(80).optional().describe('Retirement age'),
}).superRefine((c, ctx) => {
  for (const k of NEEDS[c.field]) {
    if ((c as Record<string, unknown>)[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `${c.field} needs ${k}` });
  }
});
const changes = z.array(change).min(1).max(5);

// #89: what app_help can explain about the app itself (src/agent/app-help.ts)
export const HELP_TOPICS = ['room', 'points', 'profile', 'budget', 'wishes', 'tasks', 'numbers', 'topics', 'planning', 'taxes', 'coach', 'data'] as const;
export type HelpTopic = (typeof HELP_TOPICS)[number];

export const TOOLS = {
  get_asset_analysis: tool({
    level: 'auto',
    description: 'Read user-recorded savings, investment accounts and holdings, physical assets, actual debt principal, CAD net worth, goal funding and latest update. Available even when unrelated purchase details are incomplete. Returns partial-data warnings and existing no-growth goal calculations. No live market feed, return attribution or automatic transfers. Use this for any asset update or investment/net-worth review.',
    input: z.object({}),
  }),
  get_financial_snapshot: tool({
    level: 'auto',
    description: 'Read the household’s finances from the app’s calculator: monthly income and spending, free cash flow, '
      + 'how it is allocated each month, the emergency fund (target, saved, gap, full-by month), accounts, debts, goals and '
      + 'any confirmed plan. Also returns today’s date in the demo. Amounts are whole Canadian dollars.',
    input: z.object({}),
  }),
  list_purchases: tool({
    level: 'auto',
    description: 'List the purchases the user is planning: price, monthly follow-on cost, the month they want it, whether '
      + 'the date is flexible, a cheaper option if any, and status. Also checks each purchase alone and all of them together '
      + 'against the money available.',
    input: z.object({}),
  }),
  compare_purchase_options: tool({
    level: 'auto',
    description: 'Compare ways to fit the planned purchases into the budget and show the comparison card to the user. '
      + 'A = everything on time with the original budget; B = postpone some purchases; C = buy the cheaper option; '
      + 'D = save a little less into the emergency fund for a few months. Returns each option’s schedule, shortfall, '
      + 'pros, cons and the recommended option. If the user hasn’t said which purchase matters most, ask first.',
    input: z.object(priority),
  }),
  preview_change: tool({
    level: 'auto',
    description: 'Try up to 5 changes on a copy of the plan and return the impact: cash flow, emergency fund and the '
      + 'purchase options before and after. Nothing is saved and nothing is shown to the user. To let the user apply '
      + 'the change, call propose_change.',
    input: z.object({ changes }),
  }),
  choose_option: tool({
    level: 'propose',
    description: 'Show the cash-flow chart and a confirmation card for one purchase option from compare_purchase_options. '
      + 'Nothing is saved until the user clicks Confirm on the card. Pass the same most_urgent and rather_wait you used '
      + 'when comparing. Only feasible options can be chosen.',
    input: z.object({ option: z.enum(['A', 'B', 'C', 'D']), ...priority }),
  }),
  propose_change: tool({
    level: 'propose',
    description: 'Show the user a card with up to 5 changes and their impact on the whole plan, with buttons to apply them '
      + 'or keep things as they are. Nothing changes until the user clicks. Also adds, removes or edits purchase wishes '
      + 'and sets the education goal or retirement age.',
    input: z.object({ title: z.string().min(1).max(60).describe('Short card title, e.g. "Lower the laptop budget"'), changes }),
  }),
  open_topic: tool({
    level: 'auto',
    description: 'Open a topic tab so the user can continue with the app’s guided flow there: the emergency fund, the '
      + 'monthly review, taxes, or one of the planning areas (retirement, education, family protection, estate, investing).',
    input: z.object({
      topic: z.enum(['purchase', 'emergency', 'review', 'tax', 'cat-retire', 'cat-edu', 'cat-protect', 'cat-estate', 'cat-invest']),
    }),
  }),
  offer_choices: tool({
    level: 'auto',
    description: 'Attach 2–5 tappable answers to the question in your reply. Ask one question at a time, then end your '
      + 'turn; the user’s pick comes back as their next message.',
    input: z.object({ options: z.array(z.string().min(1).max(40)).min(2).max(5) }),
  }),
  app_help: tool({
    level: 'auto',
    description: 'How to use Monetra itself: what each feature does, where it is on the page, the steps, and what the app '
      + 'can’t do. Call it before answering any question about the app: where to find or change something, what a button, '
      + 'the room or points are for, or whether the app can do something. Pass the topic that fits, or leave it out to get all of them.',
    input: z.object({
      topic: z.enum(HELP_TOPICS).optional().describe(
        'room (the avatar and the things to tap in it), points (earning them, decor), profile (your numbers, the avatar, '
        + 'starting over), budget (the monthly split and spending budgets), wishes (adding, changing or removing purchase '
        + 'wishes and goals), tasks (tasks, reminders, calendar export), numbers (how a number is worked out), topics (the '
        + 'chat and its topic tabs), planning (the six planning areas and the guide), taxes, coach (My coach settings and '
        + 'rules), data (where progress is saved, resetting, AI or rule-based coach)',
      ),
    }),
  }),
};

export type ToolName = keyof typeof TOOLS;
export type ToolInput<N extends ToolName> = z.infer<(typeof TOOLS)[N]['input']>;
export type ChangeInput = z.infer<typeof change>;
export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];
export const isToolName = (n: unknown): n is ToolName => typeof n === 'string' && Object.hasOwn(TOOLS, n);

type JsonSchema = { type: 'object'; [k: string]: unknown };
function jsonSchema(s: z.ZodObject): JsonSchema {
  const out = { ...z.toJSONSchema(s) } as JsonSchema;
  delete out.$schema;   // some compatible APIs don't accept this field
  return out;
}

/** Format sent to the model (tools in the Anthropic Messages API) */
export function modelTools(): { name: ToolName; description: string; input_schema: JsonSchema }[] {
  return TOOL_NAMES.map(name => ({ name, description: TOOLS[name].description, input_schema: jsonSchema(TOOLS[name].input) }));
}

/* Tools the MCP server exposes (mcp/server.ts): the ones that only read and calculate, and don't need the page.
 * The others post cards, open topics, offer buttons or explain the app's UI, which an external agent can't use.
 * Descriptions that mention the page are replaced here; the rest are shared with the coach.
 */
export const MCP_TOOL_NAMES = ['get_financial_snapshot', 'list_purchases', 'compare_purchase_options', 'preview_change', 'get_asset_analysis'] as const satisfies readonly ToolName[];
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

const MCP_DESCRIPTIONS: Partial<Record<McpToolName, string>> = {
  compare_purchase_options: 'Compare ways to fit the planned purchases into the budget. A = everything on time with the original '
    + 'budget; B = postpone some purchases; C = buy the cheaper option; D = save a little less into the emergency fund for a few '
    + 'months. Returns each option’s schedule, shortfall, pros, cons and the recommended option. If the user hasn’t said which '
    + 'purchase matters most, ask first.',
  preview_change: 'Try up to 5 changes on a copy of the plan and return the impact: cash flow, emergency fund and the purchase '
    + 'options before and after. Nothing is saved, and changes don’t carry over to later calls: pass every change you want to '
    + 'see together in one call.',
};

/** MCP tool format, for the tools the MCP server exposes */
export function mcpTools() {
  return MCP_TOOL_NAMES.map(name => ({
    name,
    description: MCP_DESCRIPTIONS[name] ?? TOOLS[name].description,
    inputSchema: jsonSchema(TOOLS[name].input),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }));
}

/** Validate the arguments from the model; on failure, return an explanation the model can read */
export function parseToolInput<N extends ToolName>(name: N, raw: unknown):
  { ok: true; input: ToolInput<N> } | { ok: false; error: string } {
  const r = TOOLS[name].input.safeParse(raw ?? {});
  if (r.success) return { ok: true, input: r.data as ToolInput<N> };
  return { ok: false, error: z.prettifyError(r.error) };
}
