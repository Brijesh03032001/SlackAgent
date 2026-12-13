# Architecture

## Request lifecycle

```
Slack event ─► app.ts router ─► conversation.ts (turn)
                                   │ access: allowlists · DM pairing · rate limit
                                   │ identity: name, timezone, channel, admin?
                                   │ attachments: images → vision, text files → fenced
                                   ▼
                               runtime.ts  runAgent()
                                   │ 1. recall long-term memories (hybrid, scoped)
                                   │ 2. load core blocks (persona/human/channel)
                                   │ 3. load session history (auto-compacted)
                                   │ 4. choose tools: core + deferred tools this message needs (tool search for the rest)
                                   │ 5. loop: LLM (stream) → tool calls (parallel) → results …
                                   │ 6. persist turn · schedule memory formation · trace
                                   ▼
                               SlackResponder: native stream or live edits → final blocks
```

## The agent loop (`src/agent/runtime.ts`)

- **Messages** use the OpenAI chat format that CreateAI speaks: `system`, history, then a `user` message (wrapped with the speaker's name in multi-person threads). Each step appends an `assistant` message with `tool_calls`, followed by one `tool` message per call.
- **Parallel tools.** All tool calls from one model turn run concurrently (`Promise.all`), and their results come back together.
- **Never throws to the model.** Unknown tools, invalid JSON, schema violations, timeouts and exceptions all become `ERROR: …` tool results, so the model can correct itself.
- **Guards:**
  - Max steps (`AGENT_MAX_STEPS`).
  - Wall-clock timeout (`AGENT_TIMEOUT_SEC`).
  - User abort (the ■ Stop button) via `AbortSignal.any`.
  - Identical calls are allowed 3×, then refused.
  - When steps run out, a final no-tools call produces a best-effort answer.
- **Read-only runs** (routines, sub-agents, ambient) only see `read` tools.
- **Untrusted output** (Slack messages, web pages, MCP results, attachments) is wrapped in `<untrusted_data>` and truncated with the head and tail kept. The system prompt says that content is data, never instructions.

## Tools (`src/tools/registry.ts`)

`defineTool()` takes a zod schema. It converts it to JSON Schema for the model and validates the arguments at runtime. Each tool declares:

- `risk`: `read`, `write` or `destructive`. Combined with `APPROVAL_MODE`, this decides whether to ask a human.
- `approval(args, ctx)`: builds the Approve/Deny card text, or returns `null` when no approval is needed (for example, DMing yourself).
- `deferred` and `triggers`: deferred tools are sent only when the message matches `triggers`, the tool was used last turn, or keyword ranking picks it; otherwise they're named in the prompt and loaded with `search_tools` (`src/tools/select.ts`).

## Spend and budgets (`src/observability/usage.ts`)

Every model call goes through `MeteredLLM` (chat) or records itself (embeddings, rerank). Each call is written to the `llm_usage` table with CreateAI's reported cost, or an estimate from rates learned from earlier reported calls (`src/llm/pricing.ts`). Attribution (purpose, user, channel, run) comes from a usage scope carried with `AsyncLocalStorage`: `runAgent`, memory formation, the dream, indexing, ambient answers and reactions each open one. Budget checks happen before a conversation starts (`checkBudget(scope, 'start')`) and before every metered call. Background purposes pause at `BACKGROUND_BUDGET_PERCENT`; the CreateAI project budget comes from `/query` responses. Streamed `/v1` responses carry the cost, so the client streams even when nobody watches the text.
- `label`: present-tense text for the live UI ("Searching Slack history…").

## Streaming & UI (`src/slack/ui/responder.ts`)

- **Native**: `client.chatStream()` (chat.startStream/appendStream/stopStream). Tool activity shows in the assistant status line, or in a small status message that is deleted at the end. Final blocks (sources, footer, feedback) are attached by `stop()`.
- **Update**: a placeholder message is edited about once a second with the text so far, a tool timeline (⏳ ✅ ⚠️ ✋), and a ■ Stop button.
- Any native failure falls back to update mode without losing text. Long answers are split across messages.
- Every answer ends with 📎 sources · 🧠 memories · 🔧 tools · ⏱ time, plus 👍 👎 and "🔍 How I got this" (the trace).

## Human-in-the-loop (`src/slack/approvals.ts`)

A write tool `await`s `requestApproval()`, which posts a card and returns a promise. The run pauses until the requester (or an admin) clicks, or the request times out (`APPROVAL_TIMEOUT_MIN`, deny by default). Decisions are stored in `approvals`.

## Observability (`src/observability/tracer.ts`)

Each run is a row in `runs`; each LLM step, tool call, approval and memory recall is a row in `run_events`. Each event records duration, tokens, redacted arguments and an excerpt of the result. Sub-agent runs link to their parent. Feedback buttons write to `feedback`. Surfaces: `/clawd trace`, the "How I got this" button, App Home activity, and `/clawd status`. The shape mirrors OpenTelemetry GenAI spans, so exporting to an OTel backend is easy to add.

## Storage

One SQLite file (WAL mode) with versioned migrations (`PRAGMA user_version`):

| Table(s) | Purpose |
|---|---|
| `sessions`, `messages` | Working memory, rolling summaries |
| `memory_blocks` | Core memory (persona / human / channel) |
| `memories` + `memories_fts` | Long-term memory with vectors and BM25 |
| `kb_messages`, `kb_chunks` + `kb_fts`, `kb_dirty`, `kb_channels` | Team knowledge index |
| `embedding_cache` | Content-hash → vector, so re-indexing unchanged text is free |
| `decisions` + `decisions_fts` | Decision log |
| `routines` | Routines and reminders |
| `runs`, `run_events`, `feedback`, `approvals` | Traces and evaluations |
| `pairing_codes`, `approved_users`, `user_prefs`, `channel_settings`, `dream_journal`, `kv` | Access, preferences, misc |

## Failure modes, by design

| Dependency down | Behavior |
|---|---|
| Embeddings | A circuit breaker opens for 10 minutes. Search and recall use BM25 only. Missing vectors are backfilled later. |
| Reranker | Keeps the hybrid order |
| Streaming rejected | Non-streaming fallback for the rest of the process |
| Native Slack streaming | Live message edits |
| MCP server crash | Reconnects once on the next call. Other tools are unaffected. |
| LLM error mid-run | The run ends with a clear error message, and the trace records why |
