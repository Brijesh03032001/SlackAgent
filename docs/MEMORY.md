# Memory

ClawdBot's memory works like a teammate's: some things are always top of mind, some come back when they're relevant, procedures are practiced skills, and sleep consolidates it all.

```
┌──────────────────────── always in context ─────────────────────────┐
│ CORE BLOCKS  persona (team-wide) · human (per person) · channel    │  ← agent edits via core_memory_update
└────────────────────────────────────────────────────────────────────┘
┌──────────────────────── recalled per message ──────────────────────┐
│ LONG-TERM MEMORIES  facts · preferences · events · decisions ·     │  ← hybrid recall, top 8 injected
│                     reflections · procedures   (scoped, temporal)  │
└────────────────────────────────────────────────────────────────────┘
┌──────────────────────── loaded on demand ──────────────────────────┐
│ SKILLS  SKILL.md procedures (built-in + learned)                   │  ← use_skill / create_skill
└────────────────────────────────────────────────────────────────────┘
┌──────────────────────── this conversation ─────────────────────────┐
│ WORKING MEMORY  recent turns + rolling summary (auto-compaction)   │
└────────────────────────────────────────────────────────────────────┘
```

## Writing memories

1. **Explicit**: the `remember` tool ("remember that I prefer bullets"), or 🧠 reactions, which distill a message into one self-contained fact.
2. **Automatic memory formation** (`memory/extractor.ts`): about 12 s after a conversation goes quiet, a fast model reads the new exchanges *plus the most related existing memories* and emits operations:
   - `add` for a new durable fact
   - `update` when a fact changed: the old memory is **invalidated** and linked to the new one through `superseded_by`
   - `invalidate` when something is no longer true
   - `profile` for a salient identity fact that goes into the `human` block
3. **Pre-compaction flush**: when a long conversation is compacted, the turns leaving the window are sent to memory formation first, so nothing important is lost.

Guardrails:
- Secrets are redacted before storage, and statements that contain secrets are refused.
- Sensitive categories (health, finances, student records, IDs) are excluded by instruction.
- Anything said in a DM can only become a personal (`user`) memory.
- The model can only update or invalidate memories that the person can see.
- **Incognito** (`/clawd incognito on`) stops all writes for that person.

## Recall scoring

For each message, `searchMemories()` scores the memories this person may see:

1. **Lexical**: FTS5 BM25 over memory text (porter stemming).
2. **Semantic**: cosine similarity of CreateAI embeddings (vectors are L2-normalized, so it's a dot product).
3. **Fusion**: Reciprocal Rank Fusion (`k = 60`), blended with the raw cosine.
4. **Final score** = `0.6·relevance + 0.2·recency + 0.2·importance/10`, where recency = `0.5^(age / half-life)` and the half-life depends on kind: preference 180 d, procedure 365 d, decision 120 d, fact 90 d, reflection 60 d, event 14 d. Age counts from the last time the memory was *used*, so frequently useful memories stay fresh.

## Privacy scopes

| Scope | Visible to | Typical source |
|---|---|---|
| `user` | Only that person, in any conversation with them | Preferences, role, anything from a DM |
| `channel` | Anyone, but only inside that channel | Project facts, private-channel knowledge |
| `team` | Everyone | Decisions, conventions, 🧠-saved public messages |

**Audience rule:** in shared channels and group threads, others can read the reply, so a person's `user` memories are recalled only when they describe *how* that person likes things (`preference`, `procedure`). Personal facts stay out of public replies. In a DM, everything about that person is available.

## Sleep-time consolidation ("dreaming")

`memory/consolidator.ts` runs nightly (`DREAM_CRON`, default 03:00), or on demand with `/clawd dream` or `npm run dream`. It only processes memory spaces that changed since the last dream, and makes at most 24 LLM calls per night:

1. **Forget**: archive memories with importance ≤ 3 that were never used in 60 days, old low-importance events, and long-superseded facts.
2. **Merge**: cluster near-duplicates (cosine ≥ 0.9, same kind) into one statement. The originals are invalidated and linked.
3. **Reflect**: rewrite the person's or channel's profile block from their top memories, and add up to 3 *new* higher-level insights (`reflection`).
4. **Journal**: write a first-person summary that appears on App Home.

## Controls

- App Home lists your profile and memories, each with a **Forget** button, plus an incognito toggle and **Forget everything about me**.
- In chat: "What do you remember about me?", "Forget X", "Update my profile: …"
- `/clawd memory`, `/clawd forget-me`, `/clawd incognito on|off`
