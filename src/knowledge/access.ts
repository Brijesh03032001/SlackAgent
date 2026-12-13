import type { Surface } from '../tools/registry.js';
import { userChannelIds } from '../slack/directory.js';

/**
 * Audience-aware access ("who will read this answer?").
 *
 *  - Local CLI: the operator's own machine → everything.
 *  - DM with the bot: only that person reads the reply → every private channel they belong to.
 *  - Shared conversation (channel, group thread, routine posting to a channel): everyone there reads
 *    the reply → private content is limited to the *current* channel (whose members are the audience).
 *    This stops "ask in #general, leak from #leadership".
 * If membership can't be determined, private content is hidden.
 */
export function isSharedContext(ctx: { surface: Surface; channelId: string | null }): boolean {
  if (ctx.surface === 'cli') return false;
  return Boolean(ctx.channelId) && !ctx.channelId!.startsWith('D');
}

export async function privateAccessFor(ctx: { surface: Surface; userId: string; channelId: string | null }): Promise<Set<string> | 'all'> {
  if (ctx.surface === 'cli') return 'all';
  const mine = (await userChannelIds(ctx.userId)) ?? new Set<string>();
  if (!isSharedContext(ctx)) return mine;
  return mine.has(ctx.channelId!) ? new Set([ctx.channelId!]) : new Set<string>();
}
