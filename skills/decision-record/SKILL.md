---
name: decision-record
description: Write an Architecture/Any Decision Record (ADR) from a discussion, covering context, options considered, the decision and its consequences, and log it to the decision log. Use when a thread reaches a decision worth documenting.
---

# Decision record (ADR)

1. Read the discussion with `read_thread`, or with `search_workspace` if the person points at a topic instead of a thread.
2. Check `search_workspace` for earlier decisions on the same topic, so you can note whether this one supersedes them.
3. Write the record:

**Title**: "ADR: <decision in a few words>"
**Status**: Accepted, Proposed, or Superseded (with a link).
**Context**: the problem and the constraints, in 2 to 4 sentences.
**Options considered**: each option with a line on its pros and cons.
**Decision**: what was chosen, who decided, and when.
**Consequences**: what changes, the trade-offs accepted, and the follow-ups.
**Sources**: links to the thread(s).

4. Call `log_decision` with a one-sentence title and the rationale so the decision is searchable later. If it's deferred, load it with `search_tools("log decision")` first.
