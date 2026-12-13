import { z } from 'zod';
import { config } from '../../config/index.js';
import { getDb } from '../../db/index.js';
import { privateAccessFor } from '../../knowledge/access.js';
import { logDecision, searchDecisions } from '../../knowledge/decisions.js';
import { whoKnows } from '../../knowledge/expertise.js';
import { formatHits, searchKnowledge } from '../../knowledge/search.js';
import { getChannel, permalinkFor, resolveChannel, resolveUser } from '../../slack/directory.js';
import { defineTool } from '../registry.js';

const knowledgeOn = () => config.features.knowledge;

/** True only for channels we know to be public (unknown ⇒ treated as private). */
function isKnownPublic(channelId: string): boolean {
  const row = getDb().prepare('SELECT is_private FROM kb_channels WHERE channel_id = ?').get(channelId) as { is_private: number } | undefined;
  return row ? !row.is_private : false;
}

export const searchWorkspaceTool = defineTool({
  name: 'search_workspace',
  description:
    "Search the team's indexed Slack history (threads and conversations) with hybrid semantic + keyword search, plus the decision log. Use for any question about what was discussed, decided, planned, or who said what. Returns excerpts with permalinks to cite.",
  input: z.object({
    query: z.string().describe('Natural-language query; include key terms, project names, people'),
    channel: z.string().optional().describe('Limit to a channel: name like "eng" or an id'),
    from_user: z.string().optional().describe('Limit to conversations involving this person (name, @handle or id)'),
    since_days: z.number().int().min(1).max(3650).optional().describe('Only conversations from the last N days'),
    limit: z.number().int().min(1).max(15).optional(),
  }),
  risk: 'read',
  category: 'knowledge',
  enabled: knowledgeOn,
  timeoutMs: 45_000,
  label: (a) => `Searching Slack history for “${a.query}”`,
  async run(args, ctx) {
    const access = await privateAccessFor(ctx);
    const channel = args.channel ? await resolveChannel(args.channel) : null;
    const user = args.from_user ? await resolveUser(args.from_user) : null;
    if (args.channel && !channel) return `Channel "${args.channel}" not found. Search without the channel filter or check the name.`;

    const hits = await searchKnowledge({
      query: args.query,
      privateAccess: access,
      channelId: channel?.id,
      userId: user?.id,
      sinceDays: args.since_days,
      limit: args.limit ?? 8,
      signal: ctx.signal,
    });
    const visible = (id: string | null) => !id || access === 'all' || access.has(id) || isKnownPublic(id);
    const decisions = searchDecisions(args.query, { channelId: channel?.id, limit: 3, visibleChannel: visible });

    for (const h of hits) ctx.cite({ title: `#${h.channelName} · ${h.header.split(' · ')[1] ?? ''}`.trim(), url: h.permalink, source: 'slack' });
    for (const d of decisions) if (d.permalink) ctx.cite({ title: `Decision #${d.id}`, url: d.permalink, source: 'decision' });

    if (!hits.length && !decisions.length) {
      return `No indexed conversations matched "${args.query}"${channel ? ` in #${channel.name}` : ''}. The bot only knows channels it has been added to.`;
    }
    const parts: string[] = [];
    if (decisions.length) {
      parts.push(`DECISION LOG:\n${decisions.map((d) => `- #${d.id} ${d.title}${d.rationale ? ` (why: ${d.rationale})` : ''}${d.permalink ? ` — ${d.permalink}` : ''}`).join('\n')}`);
    }
    if (hits.length) parts.push(`CONVERSATIONS:\n${formatHits(hits)}`);
    return { text: parts.join('\n\n'), untrusted: true };
  },
});

export const whoKnowsTool = defineTool({
  name: 'who_knows',
  deferred: true,
  triggers: /\b(who (knows|owns|works on|worked on|can help|is the (expert|owner|person))|expert|point of contact|owner of)\b/i,
  description: 'Find the people who know the most about a topic, based on who participates in the most relevant Slack conversations. Great for "who should I ask about X?"',
  input: z.object({ topic: z.string() }),
  risk: 'read',
  category: 'knowledge',
  enabled: knowledgeOn,
  label: (a) => `Finding experts on “${a.topic}”`,
  async run(args, ctx) {
    const experts = await whoKnows(args.topic, await privateAccessFor(ctx), new Set([ctx.userId]));
    if (!experts.length) return `I couldn't find anyone clearly associated with "${args.topic}" in the indexed channels.`;
    return experts
      .map((e, i) => `${i + 1}. ${e.name} (<@${e.userId}>) — ${e.conversations} relevant conversation(s); e.g. ${e.evidence.header}${e.evidence.permalink ? ` ${e.evidence.permalink}` : ''}`)
      .join('\n');
  },
});

export const logDecisionTool = defineTool({
  name: 'log_decision',
  triggers: /\b(decid\w*|decision|we('re| are) going with|agreed|let'?s go with|adr|log (this|that))\b/i,
  description: 'Record a team decision in the decision log (what was decided, why, by whom). Use when a conversation reaches a clear decision or someone asks to log one.',
  input: z.object({
    title: z.string().min(5).max(300).describe('The decision, stated plainly'),
    rationale: z.string().max(1000).optional(),
    decided_by: z.string().optional().describe('Who made the decision'),
  }),
  risk: 'write',
  category: 'knowledge',
  deferred: true,
  label: () => 'Logging decision',
  async run(args, ctx) {
    const channel = ctx.channelId ? await getChannel(ctx.channelId) : null;
    const d = await logDecision({
      channelId: ctx.channelId,
      isPrivate: channel ? channel.isPrivate || channel.isIm : true,
      title: args.title,
      rationale: args.rationale,
      decidedBy: args.decided_by,
      permalink: ctx.channelId && ctx.threadTs ? permalinkFor(ctx.channelId, ctx.threadTs) : undefined,
      createdBy: ctx.userId,
    });
    return `Logged decision #${d.id}: ${d.title}`;
  },
});

export const knowledgeTools = [searchWorkspaceTool, whoKnowsTool, logDecisionTool];
