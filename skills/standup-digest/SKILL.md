---
name: standup-digest
description: Turn recent channel activity into a skimmable standup digest (shipped, in progress, blockers, decisions, asks). Use for daily or weekly digests and "what happened in #channel" requests.
---

# Standup digest

1. Gather material.
   - Use `read_channel` with `since_hours` for each channel named (default: the last 24h, or 72h on Mondays).
   - Use `search_workspace` with `since_days` for any project the person asks about.
   - Skip bot noise, join messages and small talk.
2. Group the material into these sections. Leave out any section that would be empty:
   - **✅ Shipped**: finished work, merged PRs, releases.
   - **🚧 In progress**: active threads and work underway, with the owner's name.
   - **⛔ Blockers**: anything waiting on someone. Name who is blocked and on whom.
   - **📌 Decisions**: anything decided. Link the thread.
   - **🙋 Asks**: open questions that need an answer.
3. Rules:
   - One line per item: *who* + *what* + a link to the source thread.
   - Put the most important items first. Use at most 12 items in total.
   - Attribute work to people by name. Never invent progress.
   - If nothing meaningful happened, say so in one line.
