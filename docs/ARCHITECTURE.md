# Architecture

How Monetra is built today, where it is heading, and when each part gets upgraded. Decisions are in [DECISIONS.md](DECISIONS.md); units, data rules and saved state are in [DATA-CONTRACT.md](DATA-CONTRACT.md). "Technical contract", "PRD" and "FLOWS-AND-ACCEPTANCE" refer to the team's product spec, which is kept separately. IDs such as `NUM-01` are backlog items.

## 1. Principles

1. **Numbers come only from deterministic code.** The engine calculates every amount, date and shortfall; the language model never produces new numbers.
2. **The model can only read, calculate and propose.** Only a user action in the UI can write to the profile, plan, tasks or memory. There are no tools for transfers, tax filing or trades, only steps and checklists.
3. **Providers are replaceable.** Model calls go through one server module; the address, key and model name come from environment variables.
4. **Working first, abstraction later.** Postponed parts state what triggers them.
5. **The UI is English only.** All copy lives in `src/legacy/locales/en.js`.

## 2. Today

### 2.1 Structure

```
Browser                                 Server                    Model provider
┌──────────────────────────────┐      ┌───────────────────┐     ┌─────────────┐
│ App (ES modules)             │      │ /api/coach        │     │ DeepSeek    │
│   engine · store · cards     │      │   system prompt   │ ──► │ Qwen        │
│ src/agent/                   │ ──►  │   tool definitions│     │ Claude      │
│   tool loop; tools run here  │ ◄──  │   checks, forwards│ ◄── │             │
└──────────────────────────────┘      └───────────────────┘     └─────────────┘
```

The API key stays on the server, and the server stores nothing. Without a key, `GET /api/coach` reports "off", the page uses rule-based flows throughout and the top bar says "Rule-based coach"; with one it says "AI coach".

### 2.2 What happens to free text

1. Composer text goes to `src/agent/`. Buttons, cards and suggested questions still use the rule-based flows: the result is certain and costs nothing. So does text typed while a rule-based flow is waiting for a number.
2. The agent sends the topic's conversation to `/api/coach`, starting each turn with an `[app] Topic: …` line. The server validates it, adds the system prompt and tool definitions, and forwards it.
3. Tools run in the browser, because the state and engine are there. Handlers get a copy of the state and return a result and any cards to post; they never write. Each run is added to the activity log (What I just did).
4. Results go back to the model, for at most 6 rounds (`LLM_MAX_TOOL_ROUNDS`). At the limit the model is told to stop; if it doesn't, the turn fails.
5. Number check: every amount in the answer, option buttons and card titles must appear in this turn's tool results or the user's message. If not, the model rewrites once; if it still fails, the text is withheld and only the cards are shown (D-17).
6. The answer is tagged "AI" and saved with its cards and conversation. On an error, timeout or lost connection the turn is discarded, the user is told, and the rule-based flow takes over.
7. Taps on cards the AI posted are recorded in the conversation with an `[app]` prefix, so the model knows next turn (D-18).

### 2.3 Folders

```
src/legacy/     app modules: engine, data, store, cards, rule-based coach, copy
src/agent/      index.ts (UI bridge), loop.ts (tool loop, no UI), tools.ts (handlers),
                numbers.ts (number check), api.ts (calls /api/coach)
src/main.ts     entry; debug handles are on window.LM
shared/         tool definitions and the /api/coach format
server/         coach.ts, prompt.ts, validate.ts, config.ts, guard.ts (access code, rate limit),
                replay.ts (record and replay), vite-plugin.ts (dev server)
api/coach.ts    deployment entry (Vercel Functions)
tests/          engine, tools, tool loop, server and UI flows; no real model calls
```

### 2.4 Technology

| Layer | Choice | Notes |
|---|---|---|
| Language | TypeScript 6.0 | New code is TS; older JS is converted when touched. Not on 7 until typescript-eslint supports it (D-14) |
| Build | Vite | |
| Model access | `@anthropic-ai/sdk` with each provider's Anthropic-compatible API | Switching providers only changes environment variables; the SDK is server-only |
| Tool inputs | zod | One definition gives the JSON schema, handler types and runtime validation (D-15) |
| State | Browser localStorage | Fictional data only |
| Tests | Vitest | The acceptance fixture is the reference for the engine; the tool loop and server use a fake model |
| CI | GitHub Actions | Typecheck, lint, test, build; no real model calls |
| Deployment | Vercel | |

### 2.5 Tools

| Tool | What it does | Level |
|---|---|---|
| `get_financial_snapshot` | Reads income, spending, allocation, emergency fund, accounts, debts, goals, the confirmed plan and the demo's "today" | auto |
| `list_purchases` | Reads the purchase list and whether items are affordable alone and together | auto |
| `compare_purchase_options` | Compares plans A–D and posts plan cards. Priorities from a clarifying question are passed as assumptions (D-16) | auto |
| `preview_change` | Tries a change on a copy and returns before and after | auto |
| `choose_option` | Posts the cash-flow chart and a confirmation card; saving takes "Confirm & save". Infeasible plans can't be chosen | propose |
| `propose_change` | Posts a change card with before, after and the effect on the whole plan: budgets, dates, monthly saving, wishes and long-term goals | propose |
| `open_topic` | Opens a topic such as the emergency fund, monthly review or taxes | auto |
| `offer_choices` | Offers 2–5 tappable options with a clarifying question | auto |
| `app_help` | Looks up how the app itself works. Contains no amounts, so it can't back up a number in an answer | auto |
| `get_asset_analysis` | Read-only net worth, data gaps and money set aside for goals (2.8) | auto |

Definitions exist once, in `shared/tools.ts`; a missing handler fails the typecheck. Invalid arguments come back as a readable error so the model can correct itself. Propose-level tools don't write either: they post a card, and the user's tap is the write. Tests run the tools on a frozen state. Names, schemas and the read-only flag map directly to MCP (3.13).

### 2.6 Provider differences

| Provider | Address and model | Watch for |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/anthropic`, `deepseek-flash` | Only accepts `deepseek-flash` and `deepseek-v4-pro` as names; ignores `is_error`, so errors go in the result text; ignores `budget_tokens`; rejects `redacted_thinking` |
| Qwen (Alibaba Cloud Model Studio, Singapore) | `https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/apps/anthropic`, e.g. `qwen3.7-plus` | Some models think by default; thinking blocks must be returned unchanged; roles must strictly alternate |
| Claude | Official address, e.g. `claude-opus-5-5` | No sampling parameters; leave `LLM_THINKING` unset for Opus 5.5 |

Requests carry only `model`, `max_tokens`, `system`, `messages` and `tools`. For compatibility the conversation is append-only, empty text blocks are left out, and consecutive user content is merged. Checked 2026-10-30 against the [DeepSeek](https://api-docs.deepseek.com/guides/anthropic_api) and [Alibaba Cloud](https://www.alibabacloud.com/help/en/model-studio/anthropic-api-messages) docs.

### 2.7 Environment variables

| Variable | Purpose |
|---|---|
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | Provider address, key and model. The key belongs only in `.env.local` or the hosting platform |
| `LLM_THINKING` | Optional, `on` or `off`; unset sends no `thinking` field |
| `LLM_MAX_TOOL_ROUNDS` | Optional, default 6 |
| `LLM_REPLAY`, `LLM_REPLAY_FILE` | Optional, record or replay model replies (3.10) |
| `LLM_ACCESS_CODE` | Optional, access code for a public deployment (3.11) |
| `LLM_RATE_PER_MIN`, `LLM_RATE_PER_DAY` | Optional, model calls per visitor per minute (default 30) and per day for the server (default 1000, resets at 00:00 UTC) |
| `LLM_FREE_TURNS` | Optional, free questions per visitor per day on the server's key (3.11). Unset: no limit locally, 5 when deployed |
| `LLM_FREE_SITE_PER_DAY` | Optional, free questions per day for all visitors together. Unset: no limit locally, 100 when deployed |
| `COACH_SECRET` | Optional, a long random value that encrypts the cookie of a connected OpenRouter account. Unset: derived from `LLM_API_KEY`, so changing that key disconnects visitors |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Optional, Upstash Redis for the counts (set by Vercel's integration). Unset: counts in memory |

### 2.8 Net worth and assets

`src/legacy/assets.ts` holds savings, investment accounts, holdings, physical assets and loan principal the user entered, in `profile.assetBook`. Chequing, emergency, education and retirement balances keep a single source in the profile. Investment accounts count either a total balance or holdings plus cash, never both; foreign currency uses a dated rate the user gives; loans count at outstanding principal. Unknown principal and valuation dates stay unknown.

Extra accounts can be earmarked for the emergency fund, education, retirement or purchases, up to the user's share. The emergency and purchase funds require money marked as available now, and physical assets never enter cash flow. Earmarks don't move money. `asset-analysis.ts` gives the read-only result; saving an update asks the AI coach for a summary when a model is on. There is no bank connection, live pricing or interest accrual.

## 3. Target

```
Browser: topic cards · plan cards · tasks · conversation · number explanations
        │  domain actions (expectedVersion, idempotency key)
        ▼
Server
  ├─ coach: model calls and tool loop, tools limited by topic
  ├─ business layer: confirmed writes, version checks, event log
  ├─ engine (shared with the browser): deterministic, results carry calcRef
  ├─ memory: propose → confirm → retrieve, deletable
  ├─ proactive events: rules, deduplication, lifecycle
  └─ MCP server: read-only tools for external agents
        │
Storage (Postgres + sign-in) · evaluation and replay · call tracing
```

### 3.1 Frontend

Native modules with a small DOM-morph renderer. Topics move out of `coach.js` into their own files as they are touched (D-23). Whether to adopt a framework is decided at the next redesign (D-11).

### 3.2 Engine and rule data

Today the engine mixes some copy into calculations and uses whole dollars. Target: a pure calculation module that returns numbers and structure only, in minor units, with a calcRef on every result and regional rules (RRSP, RESP, CGEB) stored as dated, sourced data. calcRef exists already; the rest waits until the server needs to run the engine.

### 3.3 Model access and coach

No streaming; one system prompt; every topic shares all tools. Next: streaming when waits get noticeable, tools and context limited by topic at around 15 tools, prompt caching where supported ([TOKEN-COST.md](TOKEN-COST.md)), and cheaper models for simple tasks. Multiple agents are to be explored, starting with latency, cost and stability (D-13).

### 3.4 Governance and confirmation

Every action has a level (`src/legacy/governance.ts`):

- **auto:** read, calculate, draft, explain.
- **confirm:** change plans, budgets, memory or facts; triggered only by a tap on a confirmation card.
- **user_only:** transfers, tax filing, trades. The product has no tool or button for them, only dated steps labelled "You do this".

Confirmation cards state what will change and what won't. Manual edits in the right panel collect in one draft, with a preview of the effect on the whole plan, and are written together on "Save changes" (#145). Target: the business layer requires a confirmation event from the UI, so a model-generated `confirmation=true` has no effect.

### 3.5 Trustworthy numbers

- **Check after writing:** see 2.2, step 5.
- **Tap a number to see its calculation** (D-21, D-22): amounts on plan, purchase, cash-flow, confirmation, emergency fund and profile cards, and in the right panel, open the formula, inputs, assumptions, date and basis.
- **Not covered yet:** amounts in conversation text, the review, reconciliation, stress, tax and change cards, goal cards, and charts.
- **Target:** the model cites a calcRef and the UI fills in the engine's number (D-08).

### 3.6 State and storage

Single-user localStorage. Confirmation cards expire when their inputs change, and confirmed writes run once ([DATA-CONTRACT.md](DATA-CONTRACT.md)). Target: a storage interface for browser and database, ownerId and version on entities, and sign-in, isolation, retention and deletion before any real data.

### 3.7 Memory

Rules the user confirms in one topic are read by all topics (`src/legacy/memory.ts`); plans that break a rule are excluded, with its source and date shown. Writing always takes a tap on a card, and memories hold no amounts. The model can't write memory. Target: retrieval by topic, and deletion that also covers summaries and old conversations.

### 3.8 Proactive events and reminders

Local reminders that pop up while the page is open, with .ics export. Target: rule triggers with deduplication and a read/dismissed lifecycle; background push comes after that.

### 3.9 Files

Attachments (PDF, image, text) in the composer are analyzed read-only and never change the profile (D-26). Text inside files is treated as data, never as instructions. Target: match extracted transactions against planned tasks.

### 3.10 Evaluation and replay

- **Evaluation:** see [EVAL.md](EVAL.md). Run by hand, not in CI, since it costs money and results vary.
- **Record and replay** (`server/replay.ts`): `LLM_REPLAY=record` saves each reply with a hash of its request; `LLM_REPLAY=replay` plays them back with no key and no model calls. Requests off the recorded script get the next reply in order, with a note in the server log; when replies run out, the page falls back to the rule-based coach. Replayed answers are labelled "AI · replay". Recordings contain no full requests and no keys.

### 3.11 Deployment and security

- With `LLM_ACCESS_CODE` set, requests without the code get the rule-based coach. A shared link carries it as `?access=<code>`; the page stores it and removes it from the address bar.
- Usage is counted in `server/usage.ts`: calls per visitor per minute, calls per day for the server, free questions per visitor per day (`LLM_FREE_TURNS`) and for the whole site (`LLM_FREE_SITE_PER_DAY`). The tool calls that answer one question count as one question. The provider's prepaid balance stays the final spending cap.
- Counts live in Redis when it is configured, so they survive restarts and every serverless instance shares them. Each limit is taken by an atomic increment, visitors are stored under a keyed hash, and keys expire within two days. If Redis can't be used, calls on the server's key are refused and the page uses the rule-based coach.
- Visitors can connect their own OpenRouter account (`server/connect.ts`, OAuth with PKCE). The key OpenRouter issues is kept in an HttpOnly, SameSite=Strict cookie, encrypted with a secret only the server has, for up to 7 days: page scripts can't read it, and the server doesn't store or log it. The host and model are fixed on the server. These requests skip the access code, the daily total and the free questions; the per-minute limit still applies.
- `vercel.json` sets a content security policy: only the app's own scripts run, the page talks only to its own server, and it can't be framed. Inline styles are allowed on attributes only, which the charts use. `npm run preview` sends the same headers.
- Only fictional data is sent. Before using real data, check where the provider stores it and whether it trains on requests.

### 3.12 Observability

The server logs one line per model call: model, duration, tokens, stop reason, tools and error class. Target: full traces of calls, tools and errors.

### 3.13 External interfaces

An MCP server exposing the read-only tools is to be explored; tool definitions are already compatible.

## 4. Risks

| Risk | Response |
|---|---|
| The model fails or is slow | Fall back to rule-based flows; replay for demos |
| Provider incompatibilities | Send only common fields; smoke-test before switching |
| The model writes a wrong number | Number check today, number references as the target |
| Abuse of the public endpoint | Access code, free-question and rate limits, spending cap |
