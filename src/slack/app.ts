/**
 * Slack app wiring (Bolt, Socket Mode).
 *
 * Routing rules:
 *  - DMs: every top-level message is a turn. DM threads go through the AI-assistant handler.
 *  - Channels: @mentions start a threaded turn. In a thread the bot already joined, the person who
 *    was talking to it can just keep replying (no re-mention needed).
 *  - Every channel message the bot can see is live-indexed into team knowledge (DMs and group DMs never are),
 *    and watched for ambient mode.
 */
import { App, Assistant, LogLevel } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import { config, requireSlack } from '../config/index.js';
import { getDb } from '../db/index.js';
import { deleteMessage, storeMessages, toKbMessage } from '../knowledge/indexer.js';
import { createLogger, errMsg } from '../logger.js';
import { clearUserBlock } from '../memory/blocks.js';
import { isIncognito, setIncognito } from '../memory/prefs.js';
import { canModify, deleteAllForUser, deleteMemory, getMemory } from '../memory/store.js';
import { formatTrace, recordFeedback } from '../observability/tracer.js';
import { setRoutineStatus } from '../scheduler/index.js';
import { approvePairing, isAdmin } from '../security/access.js';
import { trackMessage } from './ambient.js';
import { decideApproval } from './approvals.js';
import { runCommand } from './commands.js';
import { getBotUserId, handleTurn, setBotUserId, stopTurn } from './conversation.js';
import { initSlackWeb, setTeamUrl } from './directory.js';
import { publishHome } from './home.js';
import { handleReaction } from './reactions.js';

const log = createLogger('slack');

let app: App | null = null;
let teamId: string | null = null;

/** Socket Mode can redeliver events; remember what we've handled recently. */
const seen = new Map<string, number>();
function firstTime(key: string): boolean {
  const t = Date.now();
  if (seen.has(key)) return false;
  seen.set(key, t);
  if (seen.size > 5000) for (const [k, v] of seen) if (t - v > 10 * 60_000) seen.delete(k);
  return true;
}

/** Should a non-mention reply in a channel thread continue the conversation? */
function isFollowUp(channelId: string, threadTs: string, userId: string): boolean {
  const sessionId = `thread:${channelId}:${threadTs}`;
  const last = getDb().prepare('SELECT role FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(sessionId) as { role: string } | undefined;
  if (last?.role !== 'assistant') return false;
  const talked = getDb().prepare(`SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' AND user_id = ? LIMIT 1`).get(sessionId, userId);
  return Boolean(talked);
}

export function getApp(): App | null {
  return app;
}

export function getTeamId(): string | null {
  return teamId;
}

export async function startSlack(): Promise<WebClient> {
  const { botToken, appToken } = requireSlack();
  initSlackWeb(botToken, config.slack.userToken);
  app = new App({
    token: botToken,
    appToken,
    socketMode: true,
    logLevel: config.logLevel === 'debug' ? LogLevel.DEBUG : LogLevel.WARN,
  });
  const web = app.client;

  const auth = await web.auth.test();
  setBotUserId(auth.user_id as string);
  teamId = (auth.team_id as string) ?? null;
  if (auth.url) setTeamUrl(auth.url as string);

  registerAssistant(app);
  registerEvents(app);
  registerActions(app);
  registerCommands(app);

  app.error(async (error) => {
    log.error(`Bolt error: ${errMsg(error)}`);
  });

  await app.start();
  log.info(`Connected to Slack as <@${auth.user_id}> in ${auth.team}`);
  return web;
}

export async function stopSlack(): Promise<void> {
  await app?.stop();
  app = null;
}

function registerAssistant(a: App): void {
  const assistant = new Assistant({
    threadStarted: async ({ say, setSuggestedPrompts, event }) => {
      const ctx = (event as { assistant_thread?: { context?: { channel_id?: string } } }).assistant_thread?.context;
      await say(`Hi! I'm ${config.botName} 👋 I know the team's Slack history, remember what matters to you, and can use connected tools. What can I do for you?`);
      const prompts = [
        { title: '☕ Catch me up', message: 'Catch me up on what I missed in my channels.' },
        { title: '🔎 What did we decide…', message: 'What did we decide recently about ' },
        { title: '🧠 What do you know about me?', message: 'What do you remember about me?' },
      ];
      if (ctx?.channel_id) prompts.unshift({ title: '📝 Summarize this channel', message: `Summarize the latest discussion in <#${ctx.channel_id}>.` });
      await setSuggestedPrompts({ prompts: prompts.slice(0, 4), title: 'Try one of these:' });
    },
    threadContextChanged: async ({ saveThreadContext }) => {
      await saveThreadContext();
    },
    userMessage: async ({ message, client, setStatus }) => {
      const m = message as { user?: string; channel: string; text?: string; ts: string; thread_ts?: string; files?: never[]; bot_id?: string };
      if (!m.user || m.bot_id || !firstTime(`${m.channel}:${m.ts}`)) return;
      await handleTurn({
        web: client,
        userId: m.user,
        channelId: m.channel,
        text: m.text ?? '',
        messageTs: m.ts,
        threadTs: m.thread_ts,
        isDM: true,
        teamId,
        files: m.files,
        setStatus: (status: string) => setStatus(status),
      });
    },
  });
  a.assistant(assistant);
}

function registerEvents(a: App): void {
  a.event('message', async ({ event, client }) => {
    const e = event as Record<string, any>;
    const channel: string = e.channel;
    const isDM = e.channel_type === 'im';
    const isGroupDM = e.channel_type === 'mpim';
    const botId = getBotUserId();

    // ---- edits & deletions keep the knowledge index truthful ----
    if (e.subtype === 'message_deleted') {
      if (!isDM && !isGroupDM && e.deleted_ts) deleteMessage(channel, e.deleted_ts);
      return;
    }
    if (e.subtype === 'message_changed') {
      if (!isDM && !isGroupDM && config.features.liveIndexing && e.message && e.message.user !== botId) {
        const kb = toKbMessage(channel, e.message);
        if (kb) storeMessages([kb]);
      }
      return;
    }
    if (e.subtype && e.subtype !== 'file_share' && e.subtype !== 'thread_broadcast') return;

    // ---- index channel traffic (never DMs, never our own messages) ----
    if (!isDM && !isGroupDM && config.features.knowledge && config.features.liveIndexing && e.user !== botId) {
      const kb = toKbMessage(channel, e);
      if (kb) storeMessages([kb]);
    }
    if (!e.user || e.bot_id || e.user === botId) return;
    if (!isDM && !isGroupDM) trackMessage({ channelId: channel, ts: e.ts, threadTs: e.thread_ts, userId: e.user, text: e.text ?? '' });

    // ---- conversation routing ----
    const mentioned = botId ? String(e.text ?? '').includes(`<@${botId}>`) : false;
    if (isDM) {
      if (e.thread_ts) return; // DM threads are handled by the assistant middleware
      if (!firstTime(`${channel}:${e.ts}`)) return;
      await handleTurn({ web: client, userId: e.user, channelId: channel, text: e.text ?? '', messageTs: e.ts, isDM: true, teamId, files: e.files });
      return;
    }
    if (mentioned) return; // app_mention handles it
    if (e.thread_ts && isFollowUp(channel, e.thread_ts, e.user) && firstTime(`${channel}:${e.ts}`)) {
      await handleTurn({ web: client, userId: e.user, channelId: channel, text: e.text ?? '', messageTs: e.ts, threadTs: e.thread_ts, isDM: false, teamId, files: e.files });
    }
  });

  a.event('app_mention', async ({ event, client }) => {
    const e = event as Record<string, any>;
    if (!e.user || !firstTime(`${e.channel}:${e.ts}`)) return;
    await handleTurn({
      web: client,
      userId: e.user,
      channelId: e.channel,
      text: e.text ?? '',
      messageTs: e.ts,
      threadTs: e.thread_ts ?? e.ts,
      isDM: false,
      teamId,
      files: e.files,
    });
  });

  a.event('reaction_added', async ({ event, client }) => {
    if (!firstTime(`react:${event.item && 'ts' in event.item ? event.item.ts : ''}:${event.reaction}:${event.user}`)) return;
    await handleReaction(client, event as never, teamId);
  });

  a.event('app_home_opened', async ({ event, client }) => {
    if (event.tab !== 'home') return;
    await publishHome(client, event.user).catch((e) => log.warn(`home publish failed: ${errMsg(e)}`));
  });
}

function registerActions(a: App): void {
  const value = (body: any): string => body.actions?.[0]?.value ?? '';

  a.action('stop_run', async ({ ack, body, client }) => {
    await ack();
    const b = body as any;
    if (!stopTurn(value(b), b.user.id) && b.channel?.id) {
      await client.chat.postEphemeral({ channel: b.channel.id, user: b.user.id, text: 'That run already finished (or isn’t yours to stop).' }).catch(() => undefined);
    }
  });

  for (const [id, approve] of [
    ['approval_approve', true],
    ['approval_deny', false],
  ] as const) {
    a.action(id, async ({ ack, body, client }) => {
      await ack();
      const b = body as any;
      const err = await decideApproval(client, value(b), b.user.id, approve);
      if (err) await client.chat.postEphemeral({ channel: b.channel?.id, user: b.user.id, text: err }).catch(() => undefined);
    });
  }

  for (const [id, rating] of [
    ['fb_up', 1],
    ['fb_down', -1],
  ] as const) {
    a.action(id, async ({ ack, body, client }) => {
      await ack();
      const b = body as any;
      recordFeedback(value(b), b.user.id, rating);
      await client.chat
        .postEphemeral({ channel: b.channel?.id, user: b.user.id, thread_ts: b.message?.thread_ts, text: rating === 1 ? 'Thanks! 🙌' : "Thanks. I'll use that. Tell me what was off and I'll remember it." })
        .catch(() => undefined);
    });
  }

  a.action('show_trace', async ({ ack, body, client }) => {
    await ack();
    const b = body as any;
    const runId = value(b);
    const owner = getDb().prepare('SELECT user_id FROM runs WHERE id = ?').get(runId) as { user_id: string } | undefined;
    const text = owner && (owner.user_id === b.user.id || isAdmin(b.user.id)) ? formatTrace(runId) : 'Only the person who asked can see how this answer was produced.';
    await client.chat.postEphemeral({ channel: b.channel?.id, user: b.user.id, thread_ts: b.message?.thread_ts, text: (text ?? 'Trace not found.').slice(0, 3900) }).catch(() => undefined);
  });

  a.action('mem_delete', async ({ ack, body, client }) => {
    await ack();
    const b = body as any;
    const mem = getMemory(value(b));
    if (mem && canModify(mem, { userId: b.user.id, channelId: null }, isAdmin(b.user.id))) deleteMemory(mem.id);
    await publishHome(client, b.user.id);
  });

  a.action('home_incognito', async ({ ack, body, client }) => {
    await ack();
    const b = body as any;
    setIncognito(b.user.id, !isIncognito(b.user.id));
    await publishHome(client, b.user.id);
  });

  a.action('home_refresh', async ({ ack, body, client }) => {
    await ack();
    await publishHome(client, (body as any).user.id);
  });

  a.action('home_catchup', async ({ ack, body, client }) => {
    await ack();
    const userId = (body as any).user.id;
    const im = await client.conversations.open({ users: userId });
    await handleTurn({ web: client, userId, channelId: im.channel!.id!, text: 'Catch me up on what I missed.', messageTs: String(Date.now() / 1000), isDM: true, teamId });
  });

  a.action('routine_cancel', async ({ ack, body, client }) => {
    await ack();
    const b = body as any;
    setRoutineStatus(Number(value(b)), 'cancelled', b.user.id);
    await publishHome(client, b.user.id);
  });

  a.action('forget_me', async ({ ack, body, client }) => {
    await ack();
    const userId = (body as any).user.id;
    deleteAllForUser(userId);
    clearUserBlock(userId);
    await publishHome(client, userId);
  });
}

function registerCommands(a: App): void {
  a.command('/clawd', async ({ ack, command, respond, client }) => {
    await ack();
    try {
      const text = await runCommand({ web: client, userId: command.user_id, channelId: command.channel_id, text: command.text ?? '', teamId });
      await respond({ response_type: 'ephemeral', text });
    } catch (error) {
      await respond({ response_type: 'ephemeral', text: `⚠️ ${errMsg(error)}` });
    }
  });

  // Legacy alias from v2
  a.command('/approve', async ({ ack, command, respond }) => {
    await ack();
    if (!isAdmin(command.user_id)) {
      await respond({ response_type: 'ephemeral', text: 'Only bot admins can approve DM access.' });
      return;
    }
    const user = approvePairing(command.text ?? '', command.user_id);
    await respond({ response_type: 'ephemeral', text: user ? `✅ <@${user}> can now DM me.` : '❌ Invalid or expired code.' });
  });
}
