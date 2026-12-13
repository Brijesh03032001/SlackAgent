# Tools, MCP, skills & routines

## Built-in tools

| Tool | Risk | What it does |
|---|---|---|
| `search_workspace` | read | Hybrid search of Slack history + decision log, with permalinks |
| `who_knows` | read | Experts on a topic |
| `catch_up` | read | What the person missed in their channels |
| `read_channel` / `read_thread` | read | Live channel or thread reading (private channels: members only) |
| `recall` | read | Search long-term memory |
| `remember` / `forget` / `core_memory_update` | write* | Manage memory (*no approval: it's the person's own memory) |
| `use_skill` | read | Load a skill's instructions |
| `create_skill` | write | Learn a new skill (approval required) |
| `send_message` / `schedule_message` | write | Post or DM on someone's behalf (approval unless it's a DM to the requester) |
| `create_routine` | write | Scheduled agent runs (approval required) |
| `set_reminder` / `list_routines` / `cancel_routine` | write/read | Reminders and routine management |
| `delegate` | read | Spawn a read-only research sub-agent (several run in parallel) |
| `log_decision` | write | Add to the decision log (deferred) |
| `fetch_url` | read | Read a public https page; private networks are blocked (deferred) |
| `lookup_user` / `list_channels` | read | Directory lookups (deferred) |

## Tool loading

Tool definitions are most of a model call's input, and CreateAI has no prompt caching, so every call pays for them again. When more than `TOOL_SEARCH_THRESHOLD` tools are usable (default 8), only a small core is always sent: `recall`, `search_workspace`, `read_channel`, `read_thread` and `use_skill`. Tools marked `deferred` (the rest of the built-ins, and all MCP tools) are loaded when:

- **the message matches the tool's `triggers` pattern**: "remind me…" loads `set_reminder`, a URL loads `fetch_url`, "every weekday…" loads `create_routine`;
- **the tool was used in the previous turn**, so follow-ups like "yes, do that" work;
- **keyword ranking matches it** (BM25 over name and description), for tools without triggers, such as MCP tools.

Anything else is still reachable. The system prompt names the tools that aren't loaded, the runtime accepts a call to any deferred tool by name, and `search_tools("create a github issue")` loads the best matches for the rest of the turn. Each run's trace records which tools were loaded and why (`/clawd trace`).

Measured on `aws/claude5_5_sonnet` with the 22 built-in tools, a short message went from 5,880 to 3,031 input tokens per call ($0.0132 → $0.0069).

## Approvals

`APPROVAL_MODE`:
- `smart` (default): destructive tools always ask. Write tools ask unless the tool says the action is harmless (for example, DMing yourself). MCP write tools ask unless the server sets `approval: "never"`.
- `always`: every write or destructive call asks.
- `never`: no prompts. Use only for trusted, single-user setups.

## MCP

`mcp/manager.ts` uses the official `@modelcontextprotocol/sdk` client:

- Transports: **stdio** (`command`/`args`/`env`), **Streamable HTTP** (`type: "http"`), and **SSE**.
- Tools are registered as `<server>__<tool>`.
- **Risk** comes from MCP annotations (`readOnlyHint`, `destructiveHint`), with verb heuristics as a fallback. Unknown verbs are treated as writes, to be safe.
- `notifications/tools/list_changed` refreshes the tool list live, and a failed call reconnects once.
- Results are flattened: text, image, resource and resource-link items, or `structuredContent`. They are fenced as untrusted and `isError` is respected.

## Skills

A skill is a folder with a `SKILL.md`:

```markdown
---
name: release-notes
description: Write release notes from merged PRs and #eng discussion. Use when asked for release notes or a changelog.
---

1. …steps, format, examples, pitfalls…
```

- The system prompt lists only names and descriptions (progressive disclosure). `use_skill` loads the full body.
- `create_skill` lets the bot learn a procedure from a conversation ("learn how we do incident retros…"). After approval it writes `skills/learned/<name>/SKILL.md`, which you can review, edit or delete in git.
- Built-in: `standup-digest`, `incident-retro`, `weekly-update`, `decision-record`.

## Routines

- **Routine**: a cron schedule (in the creator's timezone), a prompt, and a target channel. At each run the agent works **read-only** with the creator's identity, and the scheduler posts the result with a footer.
- **Reminder**: a one-shot message with no LLM call.
- Manage routines with `/clawd routines`, `/clawd cancel <id>`, the App Home tab, or by asking ("pause routine 3").

## Adding your own tool

```ts
// src/tools/builtin/mytool.ts
export const myTool = defineTool({
  name: 'get_oncall',
  description: 'Who is on call for a service right now',
  input: z.object({ service: z.string() }),
  risk: 'read',
  category: 'ops',
  label: (a) => `Checking on-call for ${a.service}`,
  async run(args, ctx) {
    const who = await pagerduty.oncall(args.service);
    return `${who.name} is on call for ${args.service}`;
  },
});
```

Then register it in `src/tools/builtin/index.ts`. Validation, approvals, tracing, timeouts and UI labels all work automatically.
