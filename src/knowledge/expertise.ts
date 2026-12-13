/**
 * "Who knows about X?" — an expertise map computed on the fly from who participates in the
 * conversations most relevant to a topic. No extra extraction or maintenance needed.
 */
import { userName } from '../slack/directory.js';
import { searchKnowledge, type KnowledgeHit } from './search.js';

export interface Expert {
  userId: string;
  name: string;
  score: number;
  conversations: number;
  evidence: KnowledgeHit;
}

export function rankExperts(hits: KnowledgeHit[], excludeUserIds: Set<string> = new Set()): { userId: string; score: number; conversations: number; evidence: KnowledgeHit }[] {
  const tally = new Map<string, { score: number; conversations: number; evidence: KnowledgeHit }>();
  hits.forEach((hit, rank) => {
    const weight = 1 / (rank + 1);
    const people = hit.userIds.filter((u) => !u.startsWith('bot:') && !excludeUserIds.has(u));
    for (const u of people) {
      const entry = tally.get(u) ?? { score: 0, conversations: 0, evidence: hit };
      entry.score += weight / Math.sqrt(people.length);
      entry.conversations += 1;
      tally.set(u, entry);
    }
  });
  return [...tally.entries()].map(([userId, v]) => ({ userId, ...v })).sort((a, b) => b.score - a.score);
}

export async function whoKnows(topic: string, privateAccess: Set<string> | 'all', excludeUserIds: Set<string>, limit = 5): Promise<Expert[]> {
  const hits = await searchKnowledge({ query: topic, privateAccess, limit: 40, rerank: false });
  const ranked = rankExperts(hits, excludeUserIds).slice(0, limit);
  const out: Expert[] = [];
  for (const r of ranked) out.push({ ...r, name: await userName(r.userId) });
  return out;
}
