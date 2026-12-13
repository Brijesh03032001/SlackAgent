/**
 * Emoji-reaction shortcuts — zero-typing ways to teach and use the team brain:
 *   🧠 :brain:          → save this message to team (or channel) memory
 *   📌 :pushpin:        → log it as a decision
 *   🔍 :mag: / ❓        → answer this question from past conversations
 *   📝 :memo:           → summarize the thread
 */
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { config } from '../config/index.js';
import { logDecision } from '../knowledge/decisions.js';
import { getLLM } from '../llm/client.js';
import { completeJSON } from '../llm/json.js';
import { createLogger, errMsg } from '../logger.js';
import { addMemory } from '../memory/store.js';
import { withUsageScope } from '../observability/usage.js';
import { isAdmin, isChannelAllowed, isUserAllowed } from '../security/access.js';
import { containsSecret } from '../security/redact.js';
import { getBotUserId, handleTurn } from './conversation.js';
import { getChannel, humanizeSlackText, permalinkFor, userName } from './directory.js';

const log = createLogger('reactions');

const REMEMBER = new Set(['brain']);
const DECISION = new Set(['pushpin', 'round_pushpin']);
const ANSWER = new Set(['mag', 'mag_right', 'question', 'grey_question']);
const SUMMARIZE = new Set(['memo', 'spiral_note_pad']);

interface FetchedMessage {
  ts: string;
  threadTs: string | null;
  userId: string | null;
  text: string;
}

async function fetchMessage(web: WebClient, channel: string, ts: string): Promise<FetchedMessage | null> {
  const hist = await web.conversations.history({ channel, latest: ts, oldest: ts, inclusive: true, limit: 1 }).catch(() => null);
  let m = hist?.messages?.find((x) => x.ts === ts);
  if (!m) {
    const replies = await web.conversations.replies({ channel, ts, limit: 1, inclusive: true, latest: ts }).catch(() => null);
    m = replies?.messages?.find((x) => x.ts === ts);
  }
  if (!m?.text) return null;
  return { ts, threadTs: m.thread_ts ?? null, userId: m.user ?? null, text: m.text };
}

export async function handleReaction(web: WebClient, event: { user: string; reaction: string; item: { type: string; channel?: string; ts?: string } }, teamId: string | null): Promise<void> {
  const { user, reaction, item } = event;
  if (item.type !== 'message' || !item.channel || !item.ts) return;
  if (user === getBotUserId()) return;
  const name = reaction.split('::')[0]!;
  if (![REMEMBER, DECISION, ANSWER, SUMMARIZE].some((s) => s.has(name))) return;
  if (!isUserAllowed(user) || !isChannelAllowed(item.channel)) return;

  const channel = item.channel;
  const msg = await fetchMessage(web, channel, item.ts);
  if (!msg) return;
  const thread = msg.threadTs ?? msg.ts;
  const isDM = channel.startsWith('D');
  const scope = { purpose: 'reaction' as const, userId: user, channelId: isDM ? null : channel, runId: null, exempt: isAdmin(user) };

  try {
    if (REMEMBER.has(name)) await withUsageScope(scope, () => rememberMessage(web, channel, msg, user));
    else if (DECISION.has(name)) await withUsageScope(scope, () => decisionFromMessage(web, channel, msg, user));
    else if (ANSWER.has(name)) {
      const author = msg.userId ? await userName(msg.userId) : 'someone';
      await handleTurn({
        web,
        userId: user,
        channelId: channel,
        text: `${author} asked: "${await humanizeSlackText(msg.text)}"\n\nAnswer this from the team's past conversations and decisions (use search_workspace), citing sources. If it hasn't been answered before, say so and suggest who might know (who_knows).`,
        messageTs: msg.ts,
        threadTs: thread,
        isDM,
        teamId,
      });
    } else if (SUMMARIZE.has(name)) {
      await handleTurn({
        web,
        userId: user,
        channelId: channel,
        text: 'Summarize this thread (use read_thread): the key points, decisions made, action items with owners, and open questions. Be concise.',
        messageTs: msg.ts,
        threadTs: thread,
        isDM,
        teamId,
      });
    }
  } catch (error) {
    log.warn(`Reaction ${name} failed: ${errMsg(error)}`);
  }
}

const DistillSchema = z.object({ memory: z.string().min(3).max(600), importance: z.number().min(1).max(10) });

async function rememberMessage(web: WebClient, channel: string, msg: FetchedMessage, reactor: string): Promise<void> {
  if (!config.features.memory) return;
  if (containsSecret(msg.text)) {
    await web.chat.postEphemeral({ channel, user: reactor, thread_ts: msg.threadTs ?? msg.ts, text: "🧠 I won't save that one — it looks like it contains a secret." });
    return;
  }
  const ch = channel.startsWith('D') ? null : await getChannel(channel);
  const author = msg.userId ? await userName(msg.userId) : 'someone';
  const text = await humanizeSlackText(msg.text);
  let content = `${author} (in ${ch ? `#${ch.name}` : 'a DM'}): ${text}`.slice(0, 600);
  let importance = 7;
  try {
    const d = await completeJSON(getLLM(), {
      system: 'Turn this Slack message into one self-contained memory statement for a team knowledge base. Name people explicitly, keep concrete details (names, numbers, dates), drop chit-chat.',
      prompt: `Channel: ${ch ? `#${ch.name}` : 'DM'}\nAuthor: ${author}\nDate: ${new Date(Number.parseFloat(msg.ts) * 1000).toISOString().slice(0, 10)}\nMessage: ${text}\n\nOutput {"memory": "...", "importance": 1-10}`,
      schema: DistillSchema,
      maxTokens: 300,
    });
    content = d.memory;
    importance = d.importance;
  } catch {
    /* fall back to raw text */
  }
  const scope = !ch ? 'user' : ch.isPrivate ? 'channel' : 'team';
  const mem = await addMemory({
    scope,
    scopeId: scope === 'user' ? reactor : scope === 'channel' ? channel : 'global',
    kind: 'fact',
    content,
    importance,
    source: 'reaction:brain',
    sourceUrl: permalinkFor(channel, msg.ts, msg.threadTs),
    createdBy: reactor,
  });
  await web.chat.postEphemeral({
    channel,
    user: reactor,
    thread_ts: msg.threadTs ?? undefined,
    text: `🧠 Saved to ${scope === 'team' ? 'team' : scope === 'channel' ? 'this channel\'s' : 'your'} memory: _${mem.content}_`,
  });
}

const DecisionSchema = z.object({
  is_decision: z.boolean(),
  title: z.string().max(300),
  rationale: z.string().max(800).optional(),
  decided_by: z.string().max(100).optional(),
});

async function decisionFromMessage(web: WebClient, channel: string, msg: FetchedMessage, reactor: string): Promise<void> {
  const ch = channel.startsWith('D') ? null : await getChannel(channel);
  let threadText = '';
  if (msg.threadTs) {
    const replies = await web.conversations.replies({ channel, ts: msg.threadTs, limit: 40 }).catch(() => null);
    const lines: string[] = [];
    for (const r of replies?.messages ?? []) {
      if (!r.text) continue;
      lines.push(`${r.user ? await userName(r.user) : 'someone'}: ${await humanizeSlackText(r.text)}`);
    }
    threadText = lines.join('\n').slice(0, 6000);
  }
  const author = msg.userId ? await userName(msg.userId) : 'someone';
  const d = await completeJSON(getLLM(), {
    system: 'Extract the decision captured by a Slack message (using the thread for context). State it plainly in one sentence. If the message is not actually a decision, set is_decision false.',
    prompt: `${threadText ? `Thread:\n${threadText}\n\n` : ''}Marked message (by ${author}): ${await humanizeSlackText(msg.text)}\n\nOutput {"is_decision": bool, "title": "...", "rationale": "...", "decided_by": "..."}`,
    schema: DecisionSchema,
    maxTokens: 400,
  });
  if (!d.is_decision) {
    await web.chat.postEphemeral({ channel, user: reactor, thread_ts: msg.threadTs ?? undefined, text: "📌 That doesn't read like a decision to me, so I didn't log it. Mention me with \"log decision: …\" to force it." });
    return;
  }
  const decision = await logDecision({
    channelId: channel,
    isPrivate: !ch || ch.isPrivate,
    title: d.title,
    rationale: d.rationale,
    decidedBy: d.decided_by ?? author,
    permalink: permalinkFor(channel, msg.ts, msg.threadTs),
    messageTs: msg.ts,
    createdBy: reactor,
  });
  await web.chat.postMessage({
    channel,
    thread_ts: msg.threadTs ?? msg.ts,
    text: `📌 Logged decision #${decision.id}: *${decision.title}*${decision.rationale ? `\n_Why:_ ${decision.rationale}` : ''}`,
  });
}
