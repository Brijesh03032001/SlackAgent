/**
 * One conversational turn in Slack: access checks → identity → live responder → agent run.
 * Used by DMs, @mentions, thread follow-ups and the AI-assistant side panel.
 */
import { randomUUID } from 'node:crypto';
import type { WebClient } from '@slack/web-api';
import type { Identity } from '../agent/prompt.js';
import { runAgent } from '../agent/runtime.js';
import { resetSession, sessionIdFor } from '../agent/session.js';
import { config } from '../config/index.js';
import { createLogger, errMsg } from '../logger.js';
import { checkBudget } from '../observability/usage.js';
import { canUseDM, createPairingCode, isAdmin, isChannelAllowed, isUserAllowed, rateLimited } from '../security/access.js';
import { getChannel, getUser, permalinkFor } from './directory.js';
import { readAttachments, type SlackFile } from './files.js';
import { requestApproval } from './approvals.js';
import { SlackResponder } from './ui/responder.js';
import { helpText } from './help.js';

const log = createLogger('conversation');

/** Active turns, so the ■ Stop button can abort them. */
const activeTurns = new Map<string, { controller: AbortController; userId: string }>();

export function stopTurn(turnId: string, userId: string): boolean {
  const turn = activeTurns.get(turnId);
  if (!turn || (turn.userId !== userId && !isAdmin(userId))) return false;
  turn.controller.abort(new Error('Stopped by user'));
  return true;
}

export interface TurnInput {
  web: WebClient;
  userId: string;
  channelId: string;
  text: string;
  messageTs: string;
  /** Thread the reply belongs in (undefined = top-level DM chat). */
  threadTs?: string;
  isDM: boolean;
  teamId: string | null;
  files?: SlackFile[];
  setStatus?: (status: string) => Promise<unknown>;
}

/** Convert Slack markup in the user's message, keeping ids so tools can still target people. */
async function humanizeInput(text: string, botUserId: string | null): Promise<string> {
  let out = botUserId ? text.replace(new RegExp(`<@${botUserId}>\\s*`, 'g'), '').trim() : text;
  const ids = [...new Set([...out.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!))];
  for (const id of ids) {
    const name = (await getUser(id))?.realName ?? id;
    out = out.replace(new RegExp(`<@${id}(?:\\|[^>]*)?>`, 'g'), `@${name} (${id})`);
  }
  return out
    .replace(/<#([A-Z0-9]+)\|([^>]*)>/g, '#$2 ($1)')
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:\/\/[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

let botUserIdRef: string | null = null;
export function setBotUserId(id: string): void {
  botUserIdRef = id;
}
export function getBotUserId(): string | null {
  return botUserIdRef;
}

export async function handleTurn(input: TurnInput): Promise<void> {
  const { web, userId, channelId } = input;
  const replyThread = input.threadTs;

  // ---- access ----
  if (!isUserAllowed(userId) || !isChannelAllowed(channelId)) {
    log.debug(`Ignoring ${userId} in ${channelId} (not allowed)`);
    return;
  }
  if (input.isDM && !canUseDM(userId)) {
    if (config.security.dmPolicy === 'pairing') {
      const code = createPairingCode(userId);
      await web.chat.postMessage({
        channel: channelId,
        thread_ts: replyThread,
        text: `👋 Hi! I need a quick approval before we can chat in DMs.\nAsk a bot admin to run \`/clawd approve ${code}\` (code expires in 1 hour).`,
      });
    } else {
      await web.chat.postMessage({ channel: channelId, thread_ts: replyThread, text: "Sorry — DMs with me are limited to approved users. Mention me in a channel instead." });
    }
    return;
  }
  if (rateLimited(userId)) {
    await web.chat.postEphemeral({ channel: channelId, user: userId, thread_ts: replyThread, text: "You're sending requests faster than I can keep up — give me a minute. ⏳" }).catch(() => undefined);
    return;
  }

  const text = await humanizeInput(input.text, botUserIdRef);
  const sessionId = sessionIdFor({ userId, channelId, threadTs: replyThread ?? null, surface: 'slack' });
  const lower = text.trim().toLowerCase();
  if (lower === 'help' || lower === '/help') {
    await web.chat.postMessage({ channel: channelId, thread_ts: replyThread, text: helpText(), mrkdwn: true });
    return;
  }
  if (lower === 'reset' || lower === '/reset' || lower === 'new conversation') {
    resetSession(sessionId);
    await web.chat.postMessage({ channel: channelId, thread_ts: replyThread, text: '🔄 Fresh start — this conversation\'s history is cleared (long-term memory is untouched).' });
    return;
  }

  // ---- identity ----
  const [user, channel] = await Promise.all([getUser(userId), input.isDM ? Promise.resolve(null) : getChannel(channelId)]);
  const identity: Identity = {
    userId,
    userName: user?.realName ?? userId,
    channelId,
    channelName: input.isDM ? null : channel?.name ?? channelId,
    threadTs: replyThread ?? null,
    teamId: input.teamId,
    isDM: input.isDM,
    isPrivateChannel: Boolean(channel?.isPrivate),
    timezone: user?.tz ?? config.timezone,
    surface: 'slack',
    isAdmin: isAdmin(userId),
  };

  // ---- budget ----
  const budget = checkBudget({ purpose: 'chat', userId, channelId: input.isDM ? null : channelId, exempt: identity.isAdmin }, 'start');
  if (!budget.ok) {
    const text = `💸 ${budget.message}`;
    await web.chat
      .postEphemeral({ channel: channelId, user: userId, thread_ts: replyThread, text })
      .catch(() => web.chat.postMessage({ channel: channelId, thread_ts: replyThread, text }))
      .catch(() => undefined);
    return;
  }

  // ---- attachments ----
  const attachments = await readAttachments(input.files);
  let prompt = text || (attachments.images.length ? 'What do you see in this image?' : '(empty message)');
  if (attachments.textBlocks.length) prompt += `\n\nAttached files:\n${attachments.textBlocks.join('\n\n')}`;
  if (attachments.skipped.length) prompt += `\n\n(Attachments I couldn't read: ${attachments.skipped.join(', ')})`;

  // ---- run ----
  const turnId = randomUUID().replace(/-/g, '').slice(0, 12);
  const controller = new AbortController();
  activeTurns.set(turnId, { controller, userId });
  const responder = new SlackResponder(web, {
    channel: channelId,
    threadTs: replyThread,
    userId,
    teamId: input.teamId,
    turnId,
    native: Boolean(replyThread),
    setStatus: input.setStatus,
  });

  try {
    await responder.start();
    const result = await runAgent({
      input: prompt,
      identity,
      sessionId,
      images: attachments.images,
      signal: controller.signal,
      trigger: input.setStatus ? 'assistant' : input.isDM ? 'dm' : 'mention',
      sourceUrl: input.isDM ? undefined : permalinkFor(channelId, input.messageTs, replyThread),
      onEvent: (e) => responder.onEvent(e),
      approve: (tool, request, signal) => requestApproval(web, { channel: channelId, threadTs: replyThread, requesterId: userId, tool, request, signal }),
    });
    await responder.finish(result);
  } catch (error) {
    log.error(`Turn failed: ${errMsg(error)}`);
    await web.chat
      .postMessage({ channel: channelId, thread_ts: replyThread, text: `⚠️ Sorry, I hit an error: ${errMsg(error).slice(0, 300)}` })
      .catch(() => undefined);
  } finally {
    activeTurns.delete(turnId);
  }
}
