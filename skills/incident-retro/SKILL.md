---
name: incident-retro
description: Write a blameless incident retrospective (timeline, impact, root cause, action items) from an incident channel or thread. Use when someone asks for a postmortem, retro, or incident summary.
---

# Blameless incident retrospective

1. Read the full incident thread or channel with `read_thread` or `read_channel`. Search for related past incidents with `search_workspace` (query: the affected system plus "incident" or "outage").
2. Build the timeline from message timestamps. Convert times to the person's timezone.
3. Write the retro in this structure:

**Summary**: 2 to 3 sentences: what broke, for whom, and for how long.

**Impact**: users or systems affected, duration, and severity, if stated.

**Timeline**: bullet list `HH:MM` covering detection, escalation, mitigation and resolution.

**Root cause**: the technical cause and the contributing factors. If the cause is unconfirmed, say so.

**What went well / what didn't**: 2 to 4 bullets each.

**Action items**: a checklist. Each item has an owner (if one was named) and a link to where it was discussed.

**Related incidents**: links to past incidents that look similar, if any.

Rules:
- Stay blameless. Describe systems and decisions, not people's failings.
- Mark anything uncertain with "(unconfirmed)".
- Offer to log the key decisions with `log_decision` and to set reminders for the action items.
