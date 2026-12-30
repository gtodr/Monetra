# Monetra · AI personal finance coach

Monetra helps individuals and families work through money decisions that compete for the same budget: compare the options, confirm a plan, follow the dated steps, and review against what actually happened. Built by team UAMMGOAT for the 2026 WAI Canada Hackathon, Challenge 2.1 (AI Personal Finance Coach).

**Status:** the v0.2 interactive prototype, now a Vite + TypeScript app with a fictional Canadian household (CAD). With a model provider configured, what you type goes to a real LLM coach that works through tool calls; buttons, cards and suggested questions follow fixed rules, and the rule-based coach answers whenever the model isn’t available. Every number comes from a deterministic engine; the language model never produces numbers of its own, and amounts in its replies are checked before they are shown. Not investment advice.

## Run locally

Requires Node 22.12 or later.

```bash
npm install
npm run dev
```

Then open <http://127.0.0.1:5173>.

To turn on the AI coach, copy `.env.example` to `.env.local`, fill in one provider (DeepSeek, Qwen or Claude) and restart `npm run dev`. The key is only used by the local `/api/coach` endpoint and never reaches the browser. Without it, the rule-based coach answers everything, unless a visitor adds their own DeepSeek or Claude key from the coach label in the top bar.

| Command | What it does |
|---|---|
| `npm run dev` | Dev server with hot reload |
| `npm test` | Engine checks against the acceptance fixture; tool, tool-loop and server tests with a fake model |
| `npm run check` | Typecheck, lint, test and build (the same steps as CI) |

## Analyze uploaded documents

Use the paperclip in the chat composer, drag files onto it, or paste an image. Attachments stay local until Send. Supported formats: PDF, PNG/JPG/WebP and TXT; up to 3 files, 10 MB each, and 8 pages per PDF. PDF pages are rendered locally with a bundled PDF.js worker before being sent to the configured vision-capable AI model.

The agent extracts entries and displays income, spending, category totals and amounts due. Transfers are excluded from income/spending. Unknown currencies are not aggregated, and partial results are labelled. Original files and image payloads are not stored in conversation history; extracted facts and analysis are saved in the browser. Uploading never applies changes to the financial profile automatically. This requires a live model with image support; recorded replays cannot analyze uploads.

## Layout

```
src/legacy/   the prototype's modules (engine, data and store are TypeScript)
src/agent/    the AI coach in the browser: tool loop, tool handlers, number check
src/main.ts   entry point
shared/       tool definitions and the /api/coach format, used by browser and server
server/       /api/coach: system prompt, request checks, model call (dev server plugin)
api/          deployment entry for /api/coach
tests/        engine, tool, tool-loop and server tests
docs/         architecture, decisions, data contract, evaluation
```
