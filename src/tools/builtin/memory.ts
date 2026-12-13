import { z } from 'zod';
import { isSharedContext } from '../../knowledge/access.js';
import { appendToBlock, replaceInBlock, type BlockLabel } from '../../memory/blocks.js';
import { addMemory, canModify, deleteMemory, getMemory, searchMemories, type MemoryScope } from '../../memory/store.js';
import { containsSecret } from '../../security/redact.js';
import { defineTool, type ToolContext } from '../registry.js';

const viewerOf = (ctx: ToolContext) => ({ userId: ctx.userId, channelId: ctx.channelId });
const isDMish = (ctx: ToolContext) => ctx.surface === 'cli' || !ctx.channelId || ctx.channelId.startsWith('D');

export const recallTool = defineTool({
  name: 'recall',
  description:
    "Search your long-term memory (facts, preferences, decisions, past events) about this person, this channel and the team. Use when the automatically recalled memories don't cover what you need.",
  input: z.object({
    query: z.string().describe('What to look for'),
    kind: z.enum(['fact', 'preference', 'event', 'decision', 'reflection', 'procedure']).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  risk: 'read',
  category: 'memory',
  label: (a) => `Recalling “${a.query}”`,
  async run(args, ctx) {
    const shared = isSharedContext(ctx);
    const hits = await searchMemories(args.query, viewerOf(ctx), {
      k: args.limit ?? 8,
      kinds: args.kind ? [args.kind] : undefined,
      userKinds: shared ? ['preference', 'procedure'] : undefined,
      minScore: 0.2,
    });
    hits.forEach((m) => ctx.memoriesUsed.add(m.id));
    if (!hits.length) return `No memories found for "${args.query}".`;
    return hits
      .map((m) => `- [${m.id}] (${m.scope}/${m.kind}, saved ${new Date(m.createdAt * 1000).toISOString().slice(0, 10)}, importance ${m.importance})${m.sourceUrl ? ` source: ${m.sourceUrl}` : ''} ${m.content}`)
      .join('\n');
  },
});

export const rememberTool = defineTool({
  name: 'remember',
  deferred: true,
  triggers: /\b(remember|note (that|down|this)|keep in mind|fyi|for future reference|save (this|that))\b/i,
  description:
    'Save a durable fact to long-term memory. Write a self-contained sentence that names people explicitly (e.g. "Priya owns the billing service"). scope: "me" = private to this person, "channel" = only this channel, "team" = workspace-wide.',
  input: z.object({
    content: z.string().min(3).max(600),
    scope: z.enum(['me', 'channel', 'team']).default('me'),
    kind: z.enum(['fact', 'preference', 'event', 'decision', 'procedure']).default('fact'),
    importance: z.number().int().min(1).max(10).default(6).describe('1 = trivia, 10 = critical'),
  }),
  risk: 'write',
  category: 'memory',
  label: () => 'Saving to memory',
  async run(args, ctx) {
    if (ctx.incognito) return 'Incognito mode is on for this person, so nothing was saved.';
    if (containsSecret(args.content)) return 'Refused: that looks like a secret or credential. Secrets are never stored in memory.';
    let scope: MemoryScope = args.scope === 'me' ? 'user' : args.scope;
    if (isDMish(ctx) && scope === 'channel') scope = 'user';
    const scopeId = scope === 'user' ? ctx.userId : scope === 'channel' ? ctx.channelId! : 'global';
    const mem = await addMemory({ scope, scopeId, kind: args.kind, content: args.content, importance: args.importance, source: `explicit:${ctx.runId}`, createdBy: ctx.userId });
    ctx.emit({ type: 'memory', action: 'saved', count: 1 });
    return `Saved memory ${mem.id} (${scope}): ${mem.content}`;
  },
});

export const forgetTool = defineTool({
  name: 'forget',
  deferred: true,
  triggers: /\b(forget|outdated|no longer (true|accurate)|not true anymore|delete (that|this|my) (memory|note))\b/i,
  description:
    'Permanently delete memories. Pass memory_id for one specific memory, or query to find and delete the matching memories this person is allowed to delete. Use when someone asks you to forget something.',
  input: z.object({
    memory_id: z.string().optional(),
    query: z.string().optional(),
  }),
  risk: 'write',
  category: 'memory',
  label: () => 'Forgetting',
  async run(args, ctx) {
    const viewer = viewerOf(ctx);
    if (args.memory_id) {
      const mem = getMemory(args.memory_id);
      if (!mem || !canModify(mem, viewer, ctx.isAdmin)) return `No memory ${args.memory_id} that you can delete.`;
      deleteMemory(mem.id);
      return `Forgot: "${mem.content}"`;
    }
    if (!args.query) return 'Provide memory_id or query.';
    const hits = (await searchMemories(args.query, viewer, { k: 10, minScore: 0.45 })).filter((m) => canModify(m, viewer, ctx.isAdmin));
    if (!hits.length) return `Nothing deletable matched "${args.query}".`;
    hits.forEach((m) => deleteMemory(m.id));
    return `Forgot ${hits.length} memor${hits.length === 1 ? 'y' : 'ies'}:\n${hits.map((m) => `- ${m.content}`).join('\n')}`;
  },
});

export const coreMemoryTool = defineTool({
  name: 'core_memory_update',
  deferred: true,
  triggers: /\b(prefer|preference|call me|my name is|my role|from now on|always|never|in this channel|be (more|less)|stop (doing|using|adding))\b/i,
  description:
    'Edit an always-visible core memory block. "human" = profile of the person you are talking to; "channel" = purpose/norms/focus of the current channel; "persona" = your own identity and team-wide conventions (admins only). operation "append" adds a bullet; "replace" swaps old_text for new_text (empty old_text rewrites the whole block).',
  input: z.object({
    block: z.enum(['human', 'channel', 'persona']),
    operation: z.enum(['append', 'replace']),
    text: z.string().max(1500).describe('Text to append, or the replacement text'),
    old_text: z.string().optional().describe('For replace: exact text to replace'),
  }),
  risk: 'write',
  category: 'memory',
  label: (a) => `Updating ${a.block} profile`,
  async run(args, ctx) {
    if (ctx.incognito) return 'Incognito mode is on, so the profile was not changed.';
    if (containsSecret(args.text)) return 'Refused: looks like a secret.';
    const label = args.block as BlockLabel;
    if (label === 'persona' && !ctx.isAdmin) return 'Only bot admins can change the persona block.';
    if (label === 'channel' && (isDMish(ctx) || !ctx.channelId)) return 'There is no channel in this conversation.';
    const ref = { userId: ctx.userId, channelId: ctx.channelId };
    const result = args.operation === 'append' ? appendToBlock(label, ref, args.text, ctx.userId) : replaceInBlock(label, ref, args.old_text ?? '', args.text, ctx.userId);
    if (!result.ok) return `ERROR: ${result.error}`;
    ctx.emit({ type: 'memory', action: 'updated', count: 1 });
    return `Updated ${label} block. It now reads:\n${result.content}`;
  },
});

export const memoryTools = [recallTool, rememberTool, forgetTool, coreMemoryTool];
