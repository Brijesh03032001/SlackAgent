# Team knowledge

## Indexing

- **Live**: every message in a channel the bot is in is stored right away (`kb_messages`), and its *unit* is marked dirty. Edits and deletions update the index.
- **Units**: a thread (root + replies) is one unit. Un-threaded messages are grouped per day into *conversation windows* (a gap of more than 20 minutes starts a new window).
- **Chunks** (`knowledge/chunker.ts`): each unit becomes chunks of at most 2,000 characters. Long threads are split with a one-message overlap, and every later part restates the thread's root question. Each chunk has a contextual header, embedded along with the text:
  `#eng · 2026-03-12 · Alice, Bob, Carol · thread`
- **Micro-batching**: a worker rebuilds dirty units every 45 s. Unchanged chunks are skipped (content hash), and embeddings are cached by hash.
- **Backfill**: on startup and every `INDEX_INTERVAL_MIN`, channels catch up incrementally. The first run goes back `INDEX_BACKFILL_DAYS`. `npm run index-now` does a full pass.
- **Never indexed**: DMs and the bot's own messages.

## Search (`knowledge/search.ts`)

```
query ─┬─ FTS5 BM25 (header ×2 weight) ──┐
       └─ vector cosine (in-memory)     ─┴─ RRF → recency boost (180-day half-life) → reranker → top-k + permalinks
```

- Filters: channel, participant, time window.
- **Privacy is audience-aware**: the rule depends on who will read the answer.
  - **DM with the bot**: you see every private channel you're a member of (checked with `users.conversations`).
  - **Shared channel or group thread**: everyone there reads the reply, so the only private content allowed is the *current* channel's. Asking in #general can never surface #leadership.
  - The same rule applies to `read_channel`, `read_thread` and `catch_up`. If membership can't be checked, private content is hidden. The local CLI sees everything.
- Permalinks are built from the workspace URL (`auth.test`), so citations cost no extra API calls.

## Decision log

React 📌 to a message, or ask the bot to log a decision. A fast model extracts the decision, the rationale and who decided, using the thread for context. If the message isn't really a decision, the bot declines. Decisions are stored in `decisions` (searchable, and included in `search_workspace` results) and mirrored into long-term memory as `team` memories (`channel` memories for private channels).

## Who knows about X?

`who_knows` runs the hybrid search for the topic (top 40 hits) and scores participants. Each hit weighs `1/rank`, split across its participants. The result is a ranked list of people, each with an example thread as evidence.

## Catch-up

`catch_up` reads the local index (fast, no Slack API calls) for the person's channels since their last catch-up (24 h by default). Messages that mention them come first, then active threads. The agent then writes the digest.

## Ambient mode

Turn it on per channel with `/clawd ambient on`. The bot remembers top-level questions. If one has no reply after `AMBIENT_DELAY_MIN` minutes:

1. It searches knowledge visible to everyone in that channel (public channels plus this channel).
2. It continues only if the reranker's top score is at least `AMBIENT_MIN_SCORE`.
3. A model must confirm that the sources *clearly* answer the question. Otherwise the bot stays silent.
4. It replies in the thread with the answer and links, and posts at most once per 15 minutes per channel.
