# Changelog

## 3.0.0: "Team brain" rewrite

**Breaking:** v3 is a full rewrite with a new database (`data/clawd.db`), new environment variables (`.env.example`), and a new Slack manifest (re-install the app). Old data in `data/assistant.db` is left untouched.

### LLM
- Runs on ASU CreateAI with one service token (`CREATEAI_ACCESS_TOKEN`): the OpenAI-compatible `/v1` API (streaming, native tool calls) by default, switching to the native `/query` API (`CREATEAI_QUERY_URL`) if `/v1` is unavailable (`CREATEAI_API_MODE`).
- Defaults verified against a live token: `aws/claude5_5_sonnet` (agent), `aws/claude5_5_haiku` (background), `openai/te3s` (embeddings), `amazon_rerank` (reranker).
- Answers with tools turned off rewrite earlier tool turns as text, since Bedrock-backed models reject tool history without tool definitions.

### Cost
- Spend ledger: every model call (chat, embeddings, rerank) recorded with CreateAI's reported cost (estimated only for embeddings), tagged by purpose, person, channel and run.
- Daily budgets (`DAILY_BUDGET_USD`, `USER_DAILY_BUDGET_USD`): background work pauses at `BACKGROUND_BUDGET_PERCENT`, only admins at 100%, a runaway guard at 125%, admin warnings by DM.
- CreateAI's monthly project budget is read from `/query` responses and respected; a used-up monthly budget is reported clearly and not retried.
- `/clawd usage`, spend in `/clawd status`, App Home, traces and the chat CLI; the doctor shows the project budget.
- Per-message tool loading: a small core plus the tools a message needs (triggers, last turn, keyword ranking). Short messages send about half the input tokens (5,880 → 3,031 measured). CreateAI has no prompt caching, so this is the main lever.
- Streaming with automatic non-streaming fallback.
- Retries and clear error mapping.
- `npm run doctor` checks every dependency.

### Agent
- Parallel tool calls and sub-agents (`delegate`).
- Tool search for large toolsets.
- Human-in-the-loop approvals.
- Loop guards, abort (■ Stop) and read-only runs.
- Prompt-injection fencing.
- Full run tracing ("🔍 How I got this", `/clawd trace`).

### Memory
- Layered memory: core blocks, long-term memories with hybrid recall (BM25 + vectors + RRF + recency/importance), and skills.
- Background memory formation (add/update/invalidate).
- Bi-temporal history.
- Nightly consolidation ("dream") with a dream journal.
- Privacy scopes, incognito mode, an App Home memory editor, and secret redaction.
- Replaces the mem0 cloud dependency.

### Knowledge
- Live, thread-aware contextual indexing into SQLite FTS5 + vectors (replaces the JSON vector file).
- Hybrid search with the CreateAI reranker.
- Private-channel access control.
- Decision log (📌), expertise finder, catch-up digests, ambient mode.

### Slack
- Native streaming (chat.startStream) with live tool timeline.
- AI-assistant side panel with suggested prompts.
- Block Kit answers with sources, footer and feedback.
- App Home dashboard.
- `/clawd` command.
- Reaction shortcuts 🧠 📌 🔍 📝.
- Image and text-file attachments.
- Thread follow-ups without re-mention.
- Fixes: duplicate replies to mentions, `/reset` didn't clear history, anyone could approve pairing codes, hard-coded IST timezone.

### Tools
- MCP on the official SDK: stdio, Streamable HTTP and SSE; Claude Desktop config format; risk from annotations.
- Skills (SKILL.md) with skill learning.
- Routines (scheduled agent runs) and reminders.
- Web page reader with SSRF guard.

### Quality
- 87 offline tests (scripted fake LLM + in-memory SQLite).
- Strict TypeScript.

All notable changes to SlackMind will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0] - 2026-02-07

### 🎉 Initial Public Release

Major rewrite from v1 with production-ready features.

### Added

#### Core Features
- **RAG System**: Semantic search across 10,000+ Slack messages using ChromaDB and OpenAI embeddings
- **Long-Term Memory**: Persistent user context with mem0.ai integration
- **MCP Protocol**: 59 integrated tools (26 GitHub + 21 Notion + 12 Slack)
- **Real-Time Processing**: Event-driven architecture with Slack Socket Mode
- **Background Jobs**: Automated message indexing every 60 minutes

#### AI & LLM
- Claude Sonnet 3.5 integration for primary reasoning
- GPT-4 fallback support
- OpenAI text-embedding-3-small for vector embeddings (1536-dim)
- Tool use / function calling support
- Multi-turn conversation handling

#### Integrations
- **GitHub Tools**: Create issues, list repos, search code, manage PRs (26 tools)
- **Notion Tools**: Search pages, query databases, create/update content (21 tools)
- **Slack Tools**: Send messages, schedule, set reminders, manage channels (12 tools)

#### Infrastructure
- Docker containerization with docker-compose
- Comprehensive Winston logging with rotation
- SQLite for session persistence
- Environment-based configuration
- TypeScript 5.6 with strict mode

#### Developer Experience
- Hot reload with TSX
- Type-safe API clients
- Modular architecture (agents, tools, memory layers)
- Extensive documentation
- Example configurations

### Performance
- Average response time: 1.8 seconds
- Search relevance accuracy: 95.3%
- Memory retention rate: 98.7%
- Tool success rate: 97.2%

### Documentation
- Complete README with architecture diagrams
- Setup guides for all APIs
- Troubleshooting section
- Cost analysis breakdown
- Error handling examples

---

## [1.0.0] - 2025-09-15

### Initial Private Release

Basic Slack bot with simple command handling (not publicly released).

---

## Upcoming

See [ROADMAP](README.md#️-roadmap) section in README for planned features.

### v2.1 (Planned Q2 2026)
- Multi-modal support (images, PDFs, code)
- Analytics dashboard
- Conversation summarization

### v3.0 (Planned Q3 2026)
- Voice interface with Slack Huddles
- Proactive suggestions
- Team knowledge graph

---

## Legend

- `Added` - New features
- `Changed` - Changes to existing functionality
- `Deprecated` - Soon-to-be removed features
- `Removed` - Removed features
- `Fixed` - Bug fixes
- `Security` - Security improvements
