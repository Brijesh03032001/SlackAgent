<div align="center">

# 🧠 ClawdBot

### An AI teammate for Slack that remembers, learns, and tracks what it costs.

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=node.js&logoColor=white)](package.json)
[![Claude](https://img.shields.io/badge/Claude-via%20ASU%20CreateAI-D97757?logo=anthropic&logoColor=white)](docs/SETUP.md)
[![Slack](https://img.shields.io/badge/Slack-Bolt%204-4A154B?logo=slack&logoColor=white)](slack-app-manifest.json)
[![MCP](https://img.shields.io/badge/MCP-stdio%20%C2%B7%20HTTP%20%C2%B7%20SSE-000000)](docs/TOOLS.md)
[![SQLite](https://img.shields.io/badge/SQLite-FTS5%20%2B%20vectors-003B57?logo=sqlite&logoColor=white)](docs/KNOWLEDGE.md)
[![Tests](https://img.shields.io/badge/tests-87%20passing-2ea44f)](tests)
[![License](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

**Self-hosted Claude agent** · **memory that tidies itself overnight** · **search over your team's history** · **MCP tools with human approval** · **built-in spend limits**

[Quick start](#-quick-start) · [What it does](#-what-it-does) · [Architecture](#-architecture) · [Engineering notes](#-engineering-notes) · [Docs](#-documentation)

</div>

---

## The hard part

A Slack bot that answers questions is easy. A teammate is much harder. It has to remember what people told it last month without leaking a private-channel fact into a public thread. It has to find the one thread where a decision was made, among thousands of messages. It has to act through tools without posting anything a person didn't approve. And it has to do all of this on a fixed university budget, through a gateway that offers no prompt caching and reports cost on only some calls.

ClawdBot is built around those limits: [memory that maintains itself](#-memory-that-maintains-itself), [search over your team's history](#-a-team-brain-not-a-chat-box), [tools behind human approval](#-an-agent-with-guardrails) and [cost engineering](#-cost-engineering).

```
you › what did we decide about the billing DB, and who should I ask about the migration?

ClawdBot › We decided to move billing to Postgres in Q2 for JSONB and better tooling
           (decided by Bob, 12 Mar) [#eng thread]. Carol volunteered to own the runbook.
           For the migration itself, Carol and Bob are the most involved
           (6 and 4 related conversations).
           📎 #eng · 2026-03-12   🧠 2 memories · 🔧 search_workspace, who_knows · ⏱ 4.1s · 💸 $0.009
```

ClawdBot runs inside your Slack workspace. It answers from your team's own conversations and cites its sources. It keeps a long-term memory, which it cleans up every night, and it can learn new skills from plain-English instructions. It uses your tools through MCP, but asks a person before it changes anything. It also runs scheduled jobs. The models are Claude, reached through **ASU CreateAI**, and all data stays in **one local SQLite file**.

## ⚡ By the numbers

<table>
<tr>
<td align="center" width="25%"><h2>−48%</h2>input tokens per call<br/><sub>5,880 → 3,031, measured live</sub></td>
<td align="center" width="25%"><h2>87</h2>offline tests<br/><sub>~4 s, zero network calls</sub></td>
<td align="center" width="25%"><h2>22</h2>built-in tools<br/><sub>5 always loaded, 17 on demand</sub></td>
<td align="center" width="25%"><h2>100%</h2>of model calls metered<br/><sub>with CreateAI's own cost figure</sub></td>
</tr>
<tr>
<td align="center"><h2>3</h2>memory layers<br/><sub>core blocks · memories · skills</sub></td>
<td align="center"><h2>90 days</h2>of Slack history searchable<br/><sub>BM25 + vectors + reranker</sub></td>
<td align="center"><h2>14 · 300 s</h2>step and time limits<br/><sub>on every agent run</sub></td>
<td align="center"><h2>1 file</h2>holds all data<br/><sub>no vector DB, no Redis</sub></td>
</tr>
</table>

## 🆚 Why it's different

Most Slack + LLM bots just pass messages to a model API. ClawdBot behaves more like a teammate who was in the room for every conversation.

| | Typical Slack + LLM bot | **ClawdBot** |
|---|---|---|
| **Memory** | The current thread, or nothing | Three layers of memory that update after every chat and get cleaned up every night |
| **Knowledge** | What the model learned in training | Searches your Slack history and cites the threads it used |
| **Tools** | Every tool schema in every prompt | Loads only the tools each message needs, and asks a person before acting |
| **Cost** | Unknown until the bill arrives | Records the cost of every call, with daily and per-person budgets and a guard on the monthly quota |
| **Trust** | No way to see how it got an answer | A trace for every answer, memories you can edit, and privacy rules that depend on who is reading |
| **Hosting** | Someone else's SaaS | Runs on your own machine or in Docker, with one SQLite file |

---

## ✨ What it does

### 🧠 Memory that maintains itself

- **Core blocks** (Letta-style) are always in the prompt: who you are, how you like answers, and what the team is working on.
- **Long-term memories** are found with hybrid recall: BM25 keyword search plus 1,536-dimension embeddings, merged with Reciprocal Rank Fusion (k = 60). Results are ranked by `0.6 · relevance + 0.2 · recency + 0.2 · importance`.
- **Memory formation** runs after every chat, on the low-cost model (mem0-style). It adds new facts, updates changed ones and retires facts that are no longer true.
- **History, not deletion** (Zep-style). An outdated fact is marked invalid and kept, so the bot can still answer "what did we used to think?"
- **The nightly "dream"** merges near-duplicates (cosine ≥ 0.90), rewrites profiles, forms new insights, archives stale memories, and writes a dream journal you can read:
  > *"Last night I reviewed 12 memory spaces, merged 4 duplicates, formed 2 new insights, and let go of 7 stale memories."*

### 📚 A team brain, not a chat box

- **Search over your Slack history.** Channels are split into chunks that follow threads, using 20-minute conversation windows. Search combines SQLite FTS5 and vectors, then the CreateAI reranker orders the results. Up to 90 days of history are backfilled, and new messages are indexed as they arrive.
- **Decision log.** React 📌 to a message, or ask "what did we decide about X?"
- **Expert finder.** Ask "who knows the most about Terraform?" and it ranks people by how involved they've been in related conversations.
- **Catch-up digests.** `/clawd catchup` DMs you a summary of what you missed.
- **Ambient mode.** When a question in a channel goes unanswered, it can offer a past answer from your history.
- **Re-indexing is cheap.** Embeddings are cached by content hash, so re-indexing text that hasn't changed costs nothing.

### 🤖 An agent with guardrails

- **Parallel tool calls** and **sub-agents** (`delegate`) that research in parallel with read-only access.
- **Human approval.** An approval card appears before anything posts, schedules or changes. Each tool is classed as read, write or destructive.
- **Loop guards.** Each run is capped at 14 steps and 300 seconds, repeated identical calls are detected, and the ■ Stop button works mid-run.
- **Prompt-injection fencing.** Tool results are marked as untrusted data, never treated as instructions. Fetched URLs are guarded against SSRF, and secrets are redacted before anything is stored.
- **Skills** (`SKILL.md`, procedural memory). Four ship with the bot (`standup-digest`, `incident-retro`, `weekly-update`, `decision-record`). Teach it more in plain English and it saves them as files you can review in git.
- **Routines.** For example: "every weekday at 9am, summarize #eng into #standup". These are scheduled agent runs that are read-only and post automatically.
- **MCP.** Paste any `mcpServers` config from Claude Desktop or Claude Code into `mcp.json`. It supports stdio, Streamable HTTP and SSE. Tool annotations decide which actions are reads and which are writes.

### 💸 Cost engineering

Profiling showed that **tool schemas were about 80% of every request's input**, and the gateway has **no prompt caching**. So each message now sends a small core set of tools plus the ones that message needs. Tools are picked by regex triggers, by what was used in the last turn, and by BM25 ranking over tool descriptions:

```
Input tokens per call, short message (measured on aws/claude5_5_sonnet)

before  ██████████████████████████████  5,880 tokens   $0.0132
after   ███████████████▌                3,031 tokens   $0.0069    −48%
        tool schemas alone: 4,686 → 1,215 (−74%)
```

Every model call (chat, embeddings and rerank) goes into a **spend ledger**. Each entry carries the cost CreateAI reported and is tagged with one of 11 purposes, the person, the channel and the run. These tags pass through async code automatically (`AsyncLocalStorage`). Budgets work in tiers:

| Threshold | What happens |
|---|---|
| **80%** of the daily budget | Background work pauses (indexing, memory formation, dreams, ambient mode, routines) |
| **100%** of the daily budget | New conversations stop for everyone except admins, and admins get a DM |
| **$1** per person per day | That person's new conversations stop |
| **125%** of the daily budget | Runaway guard: runs that are already going stop too (admins exempt) |
| **95% / 100%** of the CreateAI monthly quota | Background work pauses at 95%. At 100% everything stops with a clear message, and nothing retries |

With the defaults ($3 a day), spend tops out at about **$90 a month**, inside a $100 CreateAI staff project budget. `/clawd usage` shows spend by activity, person and model.

### 🔍 Transparent and controllable

- Every answer shows **sources, memories used, tools called, time and cost**, plus a **🔍 How I got this** trace with tokens and cost for each step.
- The **App Home** tab shows what it remembers about you, with a Forget button next to each item.
- **Incognito mode** and **forget everything** are one click each.
- **Privacy depends on who's reading.** Memories are scoped to a user, a channel or the team. Anything learned in a DM or a private channel only appears where everyone reading is allowed to see it.

### 💬 Slack-native

- Works in DMs, @mentions, the **AI assistant side panel** (with suggested prompts and live status) and threads it has already joined, with no need to re-mention it.
- Answers **stream token by token** through Slack's native streaming, with a live tool timeline and a ■ Stop button.
- **Reaction shortcuts:** 🧠 saves to team memory · 📌 logs a decision · 🔍 answers from history · 📝 summarizes the thread.
- Accepts **images** (vision) and **text, code or CSV files**.

---

## 🏗 Architecture

```mermaid
flowchart LR
  subgraph Slack
    DM[DMs / mentions / assistant panel]
    RX[Reactions 🧠📌🔍📝]
    HOME[App Home]
    CH[(Channel messages)]
  end

  DM --> TURN[Conversation turn<br/>access · rate limit · budget · files]
  RX --> TURN
  TURN --> AGENT

  subgraph AGENT[Agent runtime]
    CTX[Context builder<br/>core blocks · recalled memories<br/>skills index · compacted history]
    SEL[Tool selection<br/>core + triggers + last turn + BM25]
    LOOP[Tool loop<br/>parallel calls · approvals<br/>loop guards]
    SUB[Sub-agents<br/>read-only, parallel]
    CTX --> SEL --> LOOP --> SUB
  end

  LOOP <--> METER[Metered LLM<br/>budget check · spend ledger]
  METER <--> LLM[ASU CreateAI<br/>/v1 streaming ⇄ /query failover<br/>chat · embeddings · reranker]
  LOOP --> TOOLS[Tools<br/>Slack · knowledge · memory<br/>skills · routines · web · MCP]
  TOOLS --> MCP[MCP servers<br/>stdio / HTTP / SSE]

  CH --> IDX[Live indexer<br/>thread-aware chunks] --> KB[(SQLite<br/>FTS5 + vectors)]
  TOOLS <--> KB
  AGENT --> MEMW[Memory formation<br/>add · update · invalidate] --> KB
  CRON[Scheduler<br/>routines · dream · backfill] --> AGENT
  CRON --> DREAM[Nightly dream<br/>merge · reflect · forget] --> KB
  AGENT --> TRACE[(Traces · feedback · spend)]
```

<details>
<summary><b>What happens when a message arrives</b></summary>

```mermaid
sequenceDiagram
  autonumber
  participant U as Slack user
  participant S as Slack turn
  participant B as Budget guard
  participant A as Agent runtime
  participant M as Memory and knowledge
  participant L as CreateAI (Claude)
  participant T as Tools and MCP
  U->>S: DM, mention or side panel
  S->>B: check daily, per-person and monthly budgets
  B-->>S: ok
  S->>A: start run (tagged with user, channel, purpose)
  A->>M: load core blocks and recall memories
  A->>A: pick tools for this message
  loop up to 14 steps or 300 s
    A->>L: stream context and selected tools
    L-->>A: text, tool calls and reported cost
    A->>T: run tools in parallel (approval card for writes)
    T-->>A: results, fenced as untrusted data
  end
  A-->>U: streamed answer with sources and trace
  A-)M: memory formation in the background (Haiku)
```

</details>

---

## 🔬 Engineering notes

These are things that only turned up when testing against the live gateway. Each one changed the design.

| Finding | Evidence | What changed |
|---|---|---|
| **The gateway has no prompt caching** | A 7,108-token prompt sent twice, with and without `cache_control`, reported 0 cached tokens every time | Per-message tool loading became the main lever for cutting cost (−48% input tokens) |
| **Bedrock rejects tool history unless tool definitions are sent** | `The toolConfig field must be defined…` returned on every final answer with tools turned off, which broke 100% of step-limit fallbacks | When tools are off, earlier tool turns are rewritten as plain text. `npm run doctor` checks this live |
| **Cost is reported only on streamed responses** | Non-streamed `/v1` calls and embeddings return no cost; streamed and `/query` calls do | The bot always streams, learns per-model rates from reported costs, and estimates only embeddings |
| **One token, two APIs** | The service token works on both the OpenAI-compatible `/v1` and the native `/query` | The client uses `/v1` (streaming, native tool calls) and switches to `/query` if `/v1` returns 404, 405 or 501 |
| **The monthly quota fails differently on each API** | `/v1` returns 429 `rate_limit_exceeded`; `/query` returns HTTP 500 with `error_type: rate_limit` | Both are mapped to one error that is never retried, and admins are told why |

---

## 🚀 Quick start

```bash
npm install
cp .env.example .env          # then fill in CREATEAI_ACCESS_TOKEN + Slack tokens
npm run doctor                # checks CreateAI (both APIs), models, tool calling, budget, embeddings, Slack scopes, MCP
npm run chat                  # talk to the agent in your terminal (no Slack needed)
npm run dev                   # run the Slack bot (Socket Mode)
```

1. **CreateAI token.** In CreateAI, go to *Project → Profile → API Keys → Request API Key* and put the service token in `CREATEAI_ACCESS_TOKEN`. `npm run doctor` lists the models your token can use. The defaults are `aws/claude5_5_sonnet` for the agent, `aws/claude5_5_haiku` for background work, `openai/te3s` for embeddings and `amazon_rerank` for reranking.
2. **Slack app.** Create an app *from a manifest* at <https://api.slack.com/apps> using [`slack-app-manifest.json`](slack-app-manifest.json). Install it, then copy the bot token (`xoxb-`) and an app-level token with `connections:write` (`xapp-`).
3. **Admins.** Put your Slack member ID in `ADMIN_USERS`. Admins approve DM access (`/clawd approve CODE`), get budget alerts and can run admin commands.
4. **Spend limits.** `DAILY_BUDGET_USD` (default 3), `USER_DAILY_BUDGET_USD` (default 1) and `BACKGROUND_BUDGET_PERCENT` (default 80).
5. **Invite the bot** to the channels it should know about. It only indexes channels it's in, and never indexes DMs.

Full walkthrough: [docs/SETUP.md](docs/SETUP.md). To run it in Docker instead:

```bash
docker compose up -d --build
```

## 💬 Commands

| Command | What it does |
|---|---|
| `/clawd help` | Lists everything it can do |
| `/clawd memory` | Shows your profile and memories |
| `/clawd forget-me` | Deletes all your personal memories |
| `/clawd incognito on\|off` | Stops or resumes learning from your chats |
| `/clawd usage` | Shows spend: your own for today. Admins also see the workspace, top people, models and the CreateAI monthly budget |
| `/clawd trace [run]` | Shows step by step how an answer was produced, with cost |
| `/clawd routines` · `/clawd cancel <id>` | Lists or cancels scheduled routines and reminders |
| `/clawd skills` | Lists skills, built-in and learned |
| `/clawd ambient on\|off` | Lets it answer unanswered questions in this channel |
| `/clawd catchup` | DMs you a digest of what you missed |
| `/clawd status` | Shows health, model, index and spend |
| `/clawd approve CODE` · `dream` · `index` | Admin only: approve DM access, run the nightly cleanup now, re-index |

In chat you can also type `help` or `reset` (`reset` clears this conversation's history; long-term memory stays).

---

## 🧪 Quality

The tests never touch the network. A scripted `FakeLLM` drives the real agent loop end to end against an in-memory SQLite database, and the tests blank the API tokens so they can't reach the real API by accident.

| Suite | Tests | Covers |
|---|---:|---|
| `runtime` | 14 | Parallel tools, approvals, read-only runs, step and repeat limits, injection fencing, tool search, sub-agents, abort |
| `usage` | 15 | Spend ledger, budget tiers, monthly quota, per-person caps, sub-agent cost roll-up, tool loading |
| `memory` | 13 | Recall scoring and RRF, add/update/invalidate, bi-temporal history, core blocks, privacy scopes, incognito |
| `createai` | 12 | Tool-history flattening, `/query` request and response, retries, `/v1` → `/query` failover |
| `misc` | 9 | Routines, pairing, skills, prompt assembly, history compaction, BM25 |
| `security` | 8 | Secret redaction, mass-mention guard, SSRF guard, Slack markup, MCP risk classification |
| `knowledge` | 6 | Thread-aware chunking, hybrid search, private-channel access, re-index on edit, expertise |
| `review-fixes` | 6 | Regression tests for code-review findings: Stop during approval, private-channel memory, lost answers |
| `responder` | 4 | Native Slack streaming, edit-mode fallback, sources and feedback blocks, errors |

```bash
npm test            # 87 offline tests, about 4 s
npm run eval        # 9 real-model evals: tool choice, memory, injection resistance
npm run typecheck   # strict TypeScript
npm run doctor      # live end-to-end check of every dependency
```

## 📈 v2 → v3

v3 is a full rewrite. An audit of v2 found 9 defects, and v3 fixes all of them.

| | v2 | **v3** |
|---|---|---|
| Model | OpenAI only (its key was failing with 401) | Claude through ASU CreateAI, with two APIs and automatic failover |
| Memory | mem0 cloud | Local memory in three layers, cleaned up nightly |
| Search | JSON-file vector store | SQLite FTS5 + vectors + reranker |
| MCP tools in each prompt | All 47 every time | Only what the message needs |
| Agent loop | No limit | 14 steps, 300 s and a repeat guard |
| Cost tracking | None | Ledger, budgets and quota guard |
| Tests | None | 87 offline tests and 9 live evals |
| Size | 19 files · 5.7K lines | 70 modules · 9.3K lines of strict TypeScript |

Also fixed: duplicate replies to mentions, `/reset` not clearing history, anyone being able to approve pairing codes, a hard-coded IST timezone, and the scheduler starting twice.

---

## 🗂 Project layout

```
src/
  agent/          runtime (tool loop), prompt, sessions + compaction, events
  llm/            CreateAI client (/v1 + /query router), metering, pricing, embeddings, reranker
  tools/          registry (zod → JSON Schema, risk levels), per-message selection, BM25, built-ins
  memory/         store (hybrid recall, bi-temporal), core blocks, extractor, consolidator ("dream")
  knowledge/      chunker, indexer (live + backfill), hybrid search, decisions, expertise
  skills/         SKILL.md loader and skill learning
  mcp/            MCP config (Claude Desktop format) and SDK client manager
  slack/          Bolt app, conversation turn, streaming responder, approvals, home, commands,
                  reactions, ambient mode, files
  scheduler/      routines, reminders, nightly jobs
  observability/  run traces, feedback, spend ledger and budgets
  security/       access control, pairing, rate limits, redaction, outbound sanitizing
  cli/            chat, doctor, eval, index-now, dream
skills/           starter skills + learned/
evals/            real-model eval cases
tests/            offline test suite (scripted fake LLM + in-memory SQLite)
```

## 📚 Documentation

- [docs/SETUP.md](docs/SETUP.md): installation, CreateAI, Slack app, spend limits, troubleshooting
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the agent loop, streaming, approvals, tracing, spend and budgets
- [docs/MEMORY.md](docs/MEMORY.md): memory layers, recall scoring, consolidation, privacy
- [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md): indexing, hybrid search, decisions, ambient mode
- [docs/TOOLS.md](docs/TOOLS.md): tool calling, tool loading, MCP, skills, routines
- [CHANGELOG.md](CHANGELOG.md): everything new in v3

## 🛡 Responsible use (ASU)

Use only approved ASU accounts and CreateAI tokens, and only for authorized university purposes. Don't give the bot access to channels or tools whose data isn't cleared for AI processing. When in doubt, check the ASU Data Classification Tool. The bot redacts secrets before storing anything and never indexes DMs. Knowledge from a private channel stays visible only to members of that channel. Every write action can require human approval (`APPROVAL_MODE=smart` by default). You are still responsible for reviewing what it produces.

## License

[MIT](LICENSE)

---

## 🧩 Part of a series on agents that take actions

|  |  |
|---|---|
| [**SlackAgent**](https://github.com/Brijesh03032001/SlackAgent) | A Slack teammate with self-maintaining memory, team search, approval-gated tools and spend budgets  ←  **you are here** |
| [**Aria**](https://github.com/Brijesh03032001/Aria) | 5 agents behind a LangGraph supervisor, gated on spoken confirmation |
| [**FoodPilot AI**](https://github.com/Brijesh03032001/foodai) | A ReAct copilot plus a validator the LLM cannot talk past |
| [**TrustMed-AI**](https://github.com/Brijesh03032001/TrustmedAi) | Retrieval you can audit, with an evaluation suite behind it |

How I build these, end to end → **[github.com/Brijesh03032001](https://github.com/Brijesh03032001)**

---

**Built by [Brijesh Kumar](https://github.com/Brijesh03032001)** · [Portfolio](https://brijeshbuilds.com) · [LinkedIn](https://linkedin.com/in/brijeshkumar03)
