import { z } from 'zod';
import { getDb, now } from '../../db/index.js';
import { isSharedContext, privateAccessFor } from '../../knowledge/access.js';
import { getLastCatchup, setLastCatchup } from '../../memory/prefs.js';
import { sanitizeOutbound } from '../../security/sanitize.js';
import {
  getUser,
  getWeb,
  humanizeSlackText,
  listChannels,
  permalinkFor,
  requireWeb,
  resolveChannel,
  resolveUser,
  userChannelIds,
  userName,
} from '../../slack/directory.js';
import { defineTool, type ToolContext } from '../registry.js';

const slackOn = () => Boolean(getWeb());

interface Target {
  channelId: string;
  label: string;
  isSelf: boolean;
}

export async function resolveTarget(target: string, ctx: ToolContext): Promise<Target | null> {
  const t = target.trim();
  if (/^(me|myself|my dm)$/i.test(t)) {
    const im = await requireWeb().conversations.open({ users: ctx.userId });
    return { channelId: im.channel!.id!, label: 'you (DM)', isSelf: true };
  }
  if (/^<#|^#|^[CG][A-Z0-9]{6,}$/.test(t)) {
    const ch = await resolveChannel(t);
    return ch ? { channelId: ch.id, label: `#${ch.name}`, isSelf: false } : null;
  }
  const user = await resolveUser(t);
  if (user) {
    const im = await requireWeb().conversations.open({ users: user.id });
    return { channelId: im.channel!.id!, label: `${user.realName} (DM)`, isSelf: user.id === ctx.userId };
  }
  const ch = await resolveChannel(t);
  return ch ? { channelId: ch.id, label: `#${ch.name}`, isSelf: false } : null;
}

/** Private channels are only readable by their members — and only shared where the audience can see them too. */
async function canRead(channelId: string, ctx: ToolContext): Promise<boolean> {
  if (ctx.surface === 'cli') return true;
  const ch = (await listChannels()).find((c) => c.id === channelId);
  if (ch && !ch.isPrivate) return true;
  const access = await privateAccessFor(ctx);
  return access === 'all' || access.has(channelId);
}

async function formatMessages(msgs: Array<{ ts?: string; user?: string; text?: string; reply_count?: number; bot_id?: string }>, channelId: string): Promise<string> {
  const lines: string[] = [];
  for (const m of msgs) {
    if (!m.text || !m.ts) continue;
    const who = m.user ? await userName(m.user) : m.bot_id ? 'bot' : 'someone';
    const when = new Date(Number.parseFloat(m.ts) * 1000).toISOString().replace('T', ' ').slice(0, 16);
    const replies = m.reply_count ? ` [${m.reply_count} replies, ts=${m.ts}]` : '';
    lines.push(`[${when} UTC] ${who}: ${(await humanizeSlackText(m.text)).slice(0, 1500)}${replies}`);
  }
  return lines.join('\n') || `(no readable messages in ${channelId} for that window)`;
}

export const readChannelTool = defineTool({
  name: 'read_channel',
  description: 'Read the most recent messages in a Slack channel (live). Use for "what\'s happening in #x" or the latest updates. For older topics use search_workspace.',
  input: z.object({
    channel: z.string().describe('Channel name like "eng" or id'),
    limit: z.number().int().min(1).max(100).optional().describe('Messages to read (default 30)'),
    since_hours: z.number().min(1).max(24 * 30).optional(),
  }),
  risk: 'read',
  category: 'slack',
  enabled: slackOn,
  label: (a) => `Reading #${a.channel.replace(/^#/, '')}`,
  async run(args, ctx) {
    const ch = await resolveChannel(args.channel);
    if (!ch) return `Channel "${args.channel}" not found.`;
    if (!(await canRead(ch.id, ctx))) return `#${ch.name} is private${isSharedContext(ctx) ? ' — I can only share it in a DM with one of its members' : " and you're not a member"}, so I can't show it here.`;
    const res = await requireWeb().conversations.history({
      channel: ch.id,
      limit: args.limit ?? 30,
      oldest: args.since_hours ? String(now() - args.since_hours * 3600) : undefined,
    });
    const msgs = [...(res.messages ?? [])].reverse();
    ctx.cite({ title: `#${ch.name}`, url: permalinkFor(ch.id, msgs[msgs.length - 1]?.ts ?? String(now())), source: 'slack' });
    return { text: `Recent messages in #${ch.name}${ch.topic ? ` (topic: ${ch.topic})` : ''}:\n${await formatMessages(msgs, ch.id)}`, untrusted: true };
  },
});

export const readThreadTool = defineTool({
  name: 'read_thread',
  description: 'Read a full Slack thread, given a message permalink or a channel + thread timestamp.',
  input: z.object({
    permalink: z.string().optional(),
    channel: z.string().optional(),
    thread_ts: z.string().optional(),
  }),
  risk: 'read',
  category: 'slack',
  enabled: slackOn,
  label: () => 'Reading thread',
  async run(args, ctx) {
    let channelId: string | undefined;
    let ts: string | undefined;
    if (args.permalink) {
      const m = /archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(args.permalink);
      const threadParam = /thread_ts=(\d+\.\d+)/.exec(args.permalink);
      if (m) {
        channelId = m[1];
        ts = threadParam?.[1] ?? `${m[2]}.${m[3]}`;
      }
    } else if (args.channel && args.thread_ts) {
      channelId = (await resolveChannel(args.channel))?.id;
      ts = args.thread_ts;
    } else if (ctx.channelId && ctx.threadTs) {
      channelId = ctx.channelId;
      ts = ctx.threadTs;
    }
    if (!channelId || !ts) return 'Provide a permalink, or channel + thread_ts.';
    if (!(await canRead(channelId, ctx))) return "That thread is in a private channel I can't share here (ask me in a DM if you're a member).";
    const res = await requireWeb().conversations.replies({ channel: channelId, ts, limit: 200 });
    ctx.cite({ title: 'thread', url: permalinkFor(channelId, ts), source: 'slack' });
    return { text: await formatMessages(res.messages ?? [], channelId), untrusted: true };
  },
});

export const catchUpTool = defineTool({
  name: 'catch_up',
  deferred: true,
  triggers: /\b(catch (me )?up|missed|what('s| is| did i) (new|miss)|while i was|since (yesterday|monday|last)|unread|recap)\b/i,
  description:
    "Gather what happened in the person's channels since they last caught up (or the last N hours): busiest conversations, threads, and messages that mention them. Summarize the result for them, highlighting decisions, action items and mentions.",
  input: z.object({ hours: z.number().min(1).max(24 * 14).optional() }),
  risk: 'read',
  category: 'slack',
  label: () => 'Collecting what you missed',
  async run(args, ctx) {
    const db = getDb();
    const since = args.hours ? now() - args.hours * 3600 : Math.max(getLastCatchup(ctx.userId) ?? 0, now() - 24 * 3600);
    // Fail closed: if membership can't be read, show nothing rather than everything.
    const member = ctx.surface === 'cli' ? null : ((await userChannelIds(ctx.userId)) ?? new Set<string>());
    const shared = isSharedContext(ctx);
    const privateIds = new Set(
      (db.prepare('SELECT channel_id FROM kb_channels WHERE is_private = 1').all() as { channel_id: string }[]).map((r) => r.channel_id),
    );
    const rows = db
      .prepare(`SELECT m.channel_id, m.ts, m.thread_ts, m.user_id, m.text, m.reply_count, c.name FROM kb_messages m LEFT JOIN kb_channels c ON c.channel_id = m.channel_id WHERE CAST(m.ts AS REAL) >= ? ORDER BY CAST(m.ts AS REAL)`)
      .all(since) as { channel_id: string; ts: string; thread_ts: string | null; user_id: string | null; text: string; reply_count: number; name: string | null }[];
    // In a shared channel, only include private channels if it's this very channel (the audience can see it).
    const visible = rows.filter((r) => (!member || member.has(r.channel_id)) && (!shared || !privateIds.has(r.channel_id) || r.channel_id === ctx.channelId));
    if (!visible.length) return `Nothing new in your channels since ${new Date(since * 1000).toISOString().slice(0, 16)} UTC (only channels I'm in are tracked).`;

    const byChannel = new Map<string, typeof visible>();
    for (const r of visible) byChannel.set(r.channel_id, [...(byChannel.get(r.channel_id) ?? []), r]);
    const ranked = [...byChannel.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 8);
    const mentionTag = `<@${ctx.userId}>`;
    const parts: string[] = [`Activity since ${new Date(since * 1000).toISOString().slice(0, 16)} UTC across ${byChannel.size} channel(s):`];
    let budget = 12_000;
    for (const [channelId, msgs] of ranked) {
      const prioritized = [
        ...msgs.filter((m) => m.text.includes(mentionTag)),
        ...msgs.filter((m) => !m.text.includes(mentionTag) && m.reply_count > 0),
        ...msgs.filter((m) => !m.text.includes(mentionTag) && m.reply_count === 0),
      ].slice(0, 25);
      prioritized.sort((a, b) => Number.parseFloat(a.ts) - Number.parseFloat(b.ts));
      const lines: string[] = [];
      for (const m of prioritized) {
        const who = m.user_id ? await userName(m.user_id) : 'someone';
        const flag = m.text.includes(mentionTag) ? ' ⟵ MENTIONS YOU' : m.reply_count > 0 ? ` [thread, ${m.reply_count} replies]` : '';
        lines.push(`  - ${who}: ${(await humanizeSlackText(m.text)).replace(/\s+/g, ' ').slice(0, 280)}${flag} (${permalinkFor(channelId, m.ts, m.thread_ts) ?? m.ts})`);
      }
      const block = `#${msgs[0]!.name ?? channelId} — ${msgs.length} message(s)\n${lines.join('\n')}`;
      if (block.length > budget) break;
      budget -= block.length;
      parts.push(block);
    }
    if (ctx.surface !== 'routine') setLastCatchup(ctx.userId);
    return { text: parts.join('\n\n'), untrusted: true };
  },
});

export const sendMessageTool = defineTool({
  name: 'send_message',
  deferred: true,
  triggers: /\b(send|post|tell|dm|announce|ping|notify|let (\w+ ){1,3}know|share (this|that|it) (in|with))\b/i,
  description: 'Post a message to a Slack channel or DM a person on behalf of the user. Requires approval unless it is a DM to the requester themself.',
  input: z.object({
    target: z.string().describe('"#channel", a person ("@name" or full name), or "me"'),
    text: z.string().min(1).max(3500).describe('Message text (Slack markdown)'),
    thread_ts: z.string().optional().describe('Reply inside this thread'),
  }),
  risk: 'write',
  category: 'slack',
  enabled: slackOn,
  label: (a) => `Sending a message to ${a.target}`,
  approval: (a) => (/^(me|myself)$/i.test(a.target.trim()) ? null : { title: `Send a message to ${a.target}`, detail: `>${sanitizeOutbound(a.text).replace(/\n/g, '\n>')}` }),
  async run(args, ctx) {
    const target = await resolveTarget(args.target, ctx);
    if (!target) return `Could not find "${args.target}".`;
    const res = await requireWeb().chat.postMessage({ channel: target.channelId, text: sanitizeOutbound(args.text), thread_ts: args.thread_ts, unfurl_links: false });
    return `Sent to ${target.label}${res.ts ? ` — ${permalinkFor(target.channelId, res.ts) ?? ''}` : ''}`;
  },
});

export const scheduleMessageTool = defineTool({
  name: 'schedule_message',
  deferred: true,
  triggers: /\b(schedule|later today|tomorrow|tonight|in \d+ (min|minute|hour)s?|at \d{1,2}(:\d\d)?\s?(am|pm)|next (week|mon|tue|wed|thu|fri)\w*)\b/i,
  description: "Schedule a plain message to be posted later (up to 120 days ahead) to a channel, person, or the user. For recurring or AI-generated posts use create_routine instead.",
  input: z.object({
    target: z.string(),
    text: z.string().min(1).max(3500),
    send_at: z.string().describe('ISO 8601 date-time WITH timezone offset, e.g. 2026-03-04T09:00:00-07:00'),
  }),
  risk: 'write',
  category: 'slack',
  enabled: slackOn,
  label: (a) => `Scheduling a message to ${a.target}`,
  approval: (a) => (/^(me|myself)$/i.test(a.target.trim()) ? null : { title: `Schedule a message to ${a.target} at ${a.send_at}`, detail: `>${sanitizeOutbound(a.text).replace(/\n/g, '\n>')}` }),
  async run(args, ctx) {
    const when = Date.parse(args.send_at);
    if (Number.isNaN(when)) return `Invalid date: ${args.send_at}`;
    if (when < Date.now() + 60_000) return 'send_at must be at least a minute in the future.';
    const target = await resolveTarget(args.target, ctx);
    if (!target) return `Could not find "${args.target}".`;
    await requireWeb().chat.scheduleMessage({ channel: target.channelId, text: sanitizeOutbound(args.text), post_at: Math.floor(when / 1000) });
    return `Scheduled for ${new Date(when).toLocaleString('en-US', { timeZone: ctx.timezone })} (${ctx.timezone}) to ${target.label}.`;
  },
});

export const lookupUserTool = defineTool({
  name: 'lookup_user',
  triggers: /(@\w)|\b(who is|who's|profile|time ?zone|job title|email|contact)\b/i,
  description: "Look up a person in the workspace: name, title, timezone and local time.",
  input: z.object({ query: z.string().describe('Name, @handle or user id') }),
  risk: 'read',
  category: 'slack',
  deferred: true,
  enabled: slackOn,
  label: (a) => `Looking up ${a.query}`,
  async run(args) {
    const u = await resolveUser(args.query);
    if (!u) return `No user matching "${args.query}".`;
    const full = await getUser(u.id);
    const local = full?.tz ? new Date().toLocaleString('en-US', { timeZone: full.tz, hour: 'numeric', minute: '2-digit', weekday: 'short' }) : null;
    return `${u.realName} (@${u.name}, <@${u.id}>)${full?.tz ? ` · timezone ${full.tz}, local time ${local}` : ''}`;
  },
});

export const listChannelsTool = defineTool({
  name: 'list_channels',
  triggers: /\b(which channels?|what channels?|list (of )?channels|channel list|where (do|should) (we|i) (post|ask))\b/i,
  description: 'List public channels in the workspace (and whether I am a member, which determines whether I can read and index them).',
  input: z.object({ filter: z.string().optional() }),
  risk: 'read',
  category: 'slack',
  deferred: true,
  enabled: slackOn,
  label: () => 'Listing channels',
  async run(args) {
    const channels = (await listChannels()).filter((c) => !c.isPrivate && (!args.filter || c.name.includes(args.filter.toLowerCase())));
    return channels
      .slice(0, 80)
      .map((c) => `#${c.name}${c.isMember ? ' (I am a member)' : ''}${c.purpose ? ` — ${c.purpose.slice(0, 80)}` : ''}`)
      .join('\n');
  },
});

export const slackTools = [readChannelTool, readThreadTool, catchUpTool, sendMessageTool, scheduleMessageTool, lookupUserTool, listChannelsTool];
