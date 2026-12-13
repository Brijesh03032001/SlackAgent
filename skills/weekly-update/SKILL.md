---
name: weekly-update
description: Write a weekly status update for stakeholders (progress, metrics, risks, next week) from team channels and the decision log. Use for "weekly update", "status report", or "exec summary" requests.
---

# Weekly stakeholder update

1. Ask which project or team the update covers if it isn't clear. Then gather the last 7 days:
   - `search_workspace` with `since_days: 7` for the project name and the key terms.
   - `read_channel` for the main project channel.
   - Use `recall` for the person's preferred format. Respect it if one is stored.
2. Write the update. Aim for under 250 words:

**TL;DR**: one sentence with the overall status: 🟢 on track, 🟡 at risk, or 🔴 off track, plus why.

**Progress this week**: 3 to 5 bullets, outcome first ("Launched X → Y users").

**Decisions**: link each decision made this week.

**Risks & asks**: what could slip, and what help is needed from whom.

**Next week**: 2 to 4 bullets.

Rules: use concrete numbers when the sources contain them, add no filler, and link every claim to its source. If this is a recurring request, offer to turn it into a routine with `create_routine`.
