# Setup

## 1. CreateAI (the model gateway)

ClawdBot talks to **ASU CreateAI** with one project service token, which works for both of CreateAI's chat APIs:

| API | Used for |
|---|---|
| OpenAI-compatible `<base>/v1` | Chat with token streaming and native tool calls (preferred), embeddings, model list |
| Native `<base>/query` | Reranking, and chat if `/v1` is unavailable (native tool calls, no streaming) |

With `CREATEAI_API_MODE=auto` (the default) the bot uses `/v1` and switches to `/query` by itself if `/v1` isn't available. Set `openai` or `query` to pin one.

1. In CreateAI, open your project → **Profile → API Keys → Request API Key**. Tokens arrive within about 24 hours.
2. Put it in `.env`:
   ```env
   CREATEAI_ACCESS_TOKEN=...
   CREATEAI_QUERY_URL=https://api-main.aiml.asu.edu/query   # or api-main-beta / api-main-poc
   ```
   The `/v1` base is derived from the query URL. A token only works in the environment it was issued for.
3. Run `npm run doctor`. It shows the token type, lists the models your token can use, and checks both chat APIs, tool calling, streaming, embeddings and the reranker.
4. Choose models:
   ```env
   AGENT_MODEL=aws/claude5_5_sonnet   # main agent: needs reliable tool calling
   FAST_MODEL=aws/claude5_5_haiku     # background work (memory, summaries, sub-agents)
   EMBEDDING_MODEL=openai/te3s        # doctor suggests an alternative if this name doesn't work
   RERANK_MODEL=amazon_rerank         # or cohere_rerank-3_5
   ```
   Use `AGENT_MODEL=defaults` to use your CreateAI project's configured model. For harder reasoning, try `aws/claude5_5_opus` (slower and costs more).

CreateAI serves Claude through AWS Bedrock, which rejects a conversation that contains tool calls unless tool definitions are sent too. When the bot asks for an answer with tools turned off (for example, at the step limit), it rewrites earlier tool turns as plain text first.

If embeddings or the reranker aren't available, the bot still works. Search falls back to keyword (BM25) ranking, and the bot retries embeddings later.

## 2. Slack app

1. Go to <https://api.slack.com/apps>, choose **Create New App → From a manifest**, and paste [`slack-app-manifest.json`](../slack-app-manifest.json).
2. **Basic Information → App-Level Tokens**: create a token with `connections:write`. That's `SLACK_APP_TOKEN` (`xapp-…`).
3. **Install App**. Copy the **Bot User OAuth Token**: that's `SLACK_BOT_TOKEN` (`xoxb-…`).
4. Upgrading from v2? Update your existing app's manifest with the new file and **reinstall**. v3 needs `assistant:write`, `files:read` and `commands`, and adds the `/clawd` command, the App Home tab, and the assistant side panel.
5. Invite the bot to channels: `/invite @ClawdBot`. It only reads and indexes channels it's a member of.

## 3. Access & safety

```env
ADMIN_USERS=U0123ABCD            # your Slack member ID (Profile → ⋮ → Copy member ID)
DM_POLICY=pairing                # open | pairing | allowlist
APPROVAL_MODE=smart              # confirm actions that affect other people
```

- **pairing**: when someone new DMs the bot, they get a code. An admin runs `/clawd approve CODE`.
- **allowlist**: only `ALLOWED_USERS` (and admins) can DM.
- **open**: anyone in the workspace can DM.
- `ALLOWED_CHANNELS` restricts which channels it responds in. Empty means every channel it's invited to.

## 4. Spend limits

CreateAI reports the cost of each request, and the bot records every model call (chat, embeddings, reranking) with that figure. Embeddings are the one exception: CreateAI doesn't price them, so they are estimated. View it with `/clawd usage`, `/clawd status`, App Home, or `/usage` in `npm run chat`.

```env
DAILY_BUDGET_USD=3               # whole workspace, per day (0 = no limit)
USER_DAILY_BUDGET_USD=1          # per person, per day
BACKGROUND_BUDGET_PERCENT=80     # background work pauses at this % of the daily budget
```

- **Background work pauses first.** At 80% of the daily budget, memory formation, indexing, ambient answers, routines and the nightly cleanup stop until midnight, keeping the rest for people's questions. Search falls back to keyword ranking.
- **At 100%,** only admins (and the local CLI) can start conversations until midnight. A conversation already running may finish, but anything stops at 125%.
- **Per person,** each user has their own daily cap. Admins are exempt.
- **Admins get a DM** once when background work pauses and once when the daily budget is reached.
- **CreateAI's monthly project budget** ($100 for staff projects, $4 for student projects) is read from CreateAI's responses. Background work pauses at 95%, and everything stops at 100% until the 1st (CreateAI would reject requests anyway). The doctor warns if the daily budget × 30 exceeds it.
- Days follow `TIMEZONE`. CreateAI's month resets on the 1st, Arizona time.

**Fewer tokens per message.** CreateAI has no prompt caching (tested in December 2026), so every model call pays for its whole prompt again, and tool definitions are the largest part. The bot always sends a small core set of tools and loads the others only when a message calls for them (`TOOL_SEARCH_THRESHOLD`; see [TOOLS.md](TOOLS.md#tool-loading)). Measured on `aws/claude5_5_sonnet`, a short message dropped from 5,880 to 3,031 input tokens per call.

## 5. MCP tools (optional)

```bash
cp mcp.example.json mcp.json
```

The format is the same as Claude Desktop and Claude Code (`mcpServers`), with `${ENV}` interpolation. Per-server options:

| Option | Meaning |
|---|---|
| `readOnly: true` | Only expose tools classified as read-only |
| `approval: "never" \| "always"` | Override the approval policy for this server's write tools |
| `allowTools` / `denyTools` | Explicit tool allow and deny lists |
| `deferred: false` | Always load these tools into the prompt instead of on demand |
| `type: "http" \| "sse"`, `url`, `headers` | Remote MCP servers |

## 6. Run

```bash
npm run chat        # terminal chat (uses the same memory/knowledge/tools)
npm run dev         # Slack bot with auto-reload
npm run index-now   # one-off full backfill of channel history
npm run dream       # run memory consolidation now
```

Production: `npm run build && npm start`, or `docker compose up -d --build`. Persist `./data` (the database) and `./skills/learned`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `CreateAI rejected the token (401)` | Check `CREATEAI_ACCESS_TOKEN`, and that `CREATEAI_QUERY_URL` points at the environment the token was issued for. |
| `Model or endpoint not found (404)` | `npm run doctor` → pick a model from the list for `AGENT_MODEL` / `FAST_MODEL` |
| "You've used today's personal AI budget" | Raise `USER_DAILY_BUDGET_USD`, or add the person to `ADMIN_USERS`. |
| Routines say "skipped: Paused" | Background work pauses at `BACKGROUND_BUDGET_PERCENT` of `DAILY_BUDGET_USD`. Check `/clawd usage`. |
| `is not supported as rerank model` | Use `RERANK_MODEL=amazon_rerank` or `cohere_rerank-3_5` (names as in the model list, without `aws/`). |
| Bot replies "I need a quick approval" | You're in `pairing` mode. Add yourself to `ADMIN_USERS`, then `/clawd approve CODE`. |
| No streaming in channels | The workspace may not allow `chat.startStream`. The bot falls back to live message edits automatically. |
| Search finds nothing | Invite the bot to the channel, then run `/clawd index` (admin) or `npm run index-now`. |
| Side panel missing | Update the manifest (needs `assistant_view` + `assistant:write`) and reinstall the app. |
