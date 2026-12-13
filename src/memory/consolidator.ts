/**
 * Sleep-time memory consolidation — "dreaming".
 *
 * Runs on a schedule (DREAM_CRON, default 03:00) or on demand (`/clawd dream`, `npm run dream`).
 * For each scope that changed since the last dream it:
 *   1. merges near-duplicate memories (cosine ≥ 0.9) into one clean statement,
 *   2. rewrites the always-in-context profile block (user / channel) from long-term memory,
 *   3. writes a few higher-level "reflections" (Generative-Agents style insights),
 *   4. archives stale, low-value memories (forgetting curve),
 *   5. records a dream-journal entry that people can read on the App Home tab.
 * All of this happens while nobody is waiting, so replies stay fast.
 */
import { z } from 'zod';
import { config } from '../config/index.js';
import { getDb, kvGet, kvSet, now } from '../db/index.js';
import { getLLM } from '../llm/client.js';
import { dot } from '../llm/embeddings.js';
import { completeJSON } from '../llm/json.js';
import { createLogger, errMsg } from '../logger.js';
import { withUsageScope } from '../observability/usage.js';
import { getBlock, setBlock } from './blocks.js';
import { addMemory, invalidateMemory, scopeMemoriesWithVectors, type MemoryScope } from './store.js';

const log = createLogger('dream');
const MAX_LLM_CALLS = 24;

export interface DreamStats {
  scopes: number;
  merged: number;
  reflections: number;
  profilesRewritten: number;
  archived: number;
  llmCalls: number;
}

let running = false;

export function isDreaming(): boolean {
  return running;
}

/** Nightly consolidation ("dream"), billed as background work. */
export function dream(): Promise<{ stats: DreamStats; summary: string } | null> {
  return withUsageScope({ purpose: 'dream', userId: null, channelId: null, runId: null, exempt: false }, () => dreamInScope());
}

async function dreamInScope(): Promise<{ stats: DreamStats; summary: string } | null> {
  if (running) return null;
  running = true;
  const db = getDb();
  const started = now();
  const since = Number(kvGet('dream:last') ?? 0);
  const journalId = Number(db.prepare('INSERT INTO dream_journal(started_at) VALUES (?)').run(started).lastInsertRowid);
  const stats: DreamStats = { scopes: 0, merged: 0, reflections: 0, profilesRewritten: 0, archived: 0, llmCalls: 0 };

  try {
    stats.archived = forget();

    const scopes = db
      .prepare(
        `SELECT scope, scope_id, COUNT(*) n FROM memories
         WHERE archived = 0 AND invalid_at IS NULL AND scope IN ('user','channel')
         GROUP BY scope, scope_id
         HAVING MAX(updated_at) > ? AND COUNT(*) >= 2
         ORDER BY MAX(updated_at) DESC LIMIT 50`,
      )
      .all(since) as { scope: MemoryScope; scope_id: string; n: number }[];

    for (const s of scopes) {
      if (stats.llmCalls >= MAX_LLM_CALLS) break;
      stats.scopes++;
      try {
        stats.merged += await mergeDuplicates(s.scope, s.scope_id, stats);
        if (stats.llmCalls < MAX_LLM_CALLS && s.n >= 4) await reflect(s.scope, s.scope_id, stats);
      } catch (error) {
        log.warn(`Dream step failed for ${s.scope}:${s.scope_id}: ${errMsg(error)}`);
      }
    }

    const summary = journalLine(stats);
    db.prepare('UPDATE dream_journal SET ended_at = ?, stats = ?, summary = ? WHERE id = ?').run(now(), JSON.stringify(stats), summary, journalId);
    kvSet('dream:last', String(started));
    log.info(`🌙 ${summary}`);
    return { stats, summary };
  } catch (error) {
    db.prepare('UPDATE dream_journal SET ended_at = ?, summary = ? WHERE id = ?').run(now(), `Dream interrupted: ${errMsg(error)}`, journalId);
    throw error;
  } finally {
    running = false;
  }
}

/** Forgetting curve: archive memories nobody has needed in a long time. No LLM needed. */
function forget(): number {
  const t = now();
  const day = 86400;
  const res1 = getDb()
    .prepare(`UPDATE memories SET archived = 1 WHERE archived = 0 AND importance <= 3 AND access_count = 0 AND updated_at < ?`)
    .run(t - 60 * day);
  const res2 = getDb()
    .prepare(`UPDATE memories SET archived = 1 WHERE archived = 0 AND kind = 'event' AND importance < 6 AND COALESCE(last_accessed_at, updated_at) < ?`)
    .run(t - 120 * day);
  const res3 = getDb()
    .prepare(`UPDATE memories SET archived = 1 WHERE archived = 0 AND invalid_at IS NOT NULL AND invalid_at < ?`)
    .run(t - 180 * day);
  return res1.changes + res2.changes + res3.changes;
}

const MergeSchema = z.object({ content: z.string().min(3).max(600), importance: z.number().min(1).max(10) });

async function mergeDuplicates(scope: MemoryScope, scopeId: string, stats: DreamStats): Promise<number> {
  const items = scopeMemoriesWithVectors(scope, scopeId).filter((m) => m.vector);
  const used = new Set<string>();
  let merged = 0;
  for (let i = 0; i < items.length; i++) {
    const a = items[i]!;
    if (used.has(a.id)) continue;
    const cluster = [a];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]!;
      if (used.has(b.id) || b.kind !== a.kind) continue;
      if (dot(a.vector!, b.vector!) >= 0.9) cluster.push(b);
    }
    if (cluster.length < 2) continue;
    if (stats.llmCalls >= MAX_LLM_CALLS) break;
    cluster.forEach((m) => used.add(m.id));
    stats.llmCalls++;
    const result = await completeJSON(getLLM(), {
      system: 'Merge near-duplicate memory statements into ONE accurate, self-contained statement. If they conflict, keep the most recent information (items are oldest → newest).',
      prompt: cluster.map((m) => `- (${new Date(m.updatedAt * 1000).toISOString().slice(0, 10)}, importance ${m.importance}) ${m.content}`).join('\n') +
        '\n\nOutput {"content": "...", "importance": 1-10}',
      schema: MergeSchema,
      model: config.llm.fastModel,
      maxTokens: 400,
    });
    const next = await addMemory({
      scope,
      scopeId,
      kind: a.kind,
      content: result.content,
      importance: result.importance,
      source: 'dream:merge',
      createdBy: a.createdBy ?? undefined,
    });
    for (const m of cluster) if (m.id !== next.id) invalidateMemory(m.id, next.id);
    merged += cluster.length - 1;
  }
  return merged;
}

const ReflectSchema = z.object({
  profile: z.string().max(1400),
  reflections: z.array(z.object({ content: z.string().min(5).max(400), importance: z.number().min(1).max(10) })).max(3).default([]),
});

async function reflect(scope: MemoryScope, scopeId: string, stats: DreamStats): Promise<void> {
  const items = scopeMemoriesWithVectors(scope, scopeId)
    .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt)
    .slice(0, 40);
  if (items.length < 4) return;
  const label = scope === 'user' ? 'human' : 'channel';
  const ref = scope === 'user' ? { userId: scopeId } : { channelId: scopeId };
  const currentProfile = getBlock(label, ref);
  stats.llmCalls++;
  const result = await completeJSON(getLLM(), {
    system: `You maintain the long-term memory of ${config.botName}, a Slack AI teammate. You are consolidating memories while the team sleeps.`,
    prompt: `${scope === 'user' ? 'Person' : 'Channel'} memories (most important first):
${items.map((m) => `- [${m.kind}] ${m.content}`).join('\n')}

Current profile block:
${currentProfile || '(empty)'}

Tasks:
1. "profile": rewrite the ${scope === 'user' ? "person's" : "channel's"} profile as concise bullet points (max ~1200 chars): ${scope === 'user' ? 'role, projects, expertise, preferences, current focus' : 'purpose, people, conventions, current focus'}. Keep anything in the current profile that is still supported.
2. "reflections": up to 3 NEW higher-level insights that are not already stated in any single memory (patterns, implications). Skip if nothing genuinely new.
Output {"profile": "...", "reflections": [{"content": "...", "importance": 1-10}]}`,
    schema: ReflectSchema,
    model: config.llm.fastModel,
    maxTokens: 1200,
  });
  if (result.profile.trim().length > 20) {
    setBlock(label, ref, result.profile, 'dream');
    stats.profilesRewritten++;
  }
  for (const r of result.reflections) {
    await addMemory({ scope, scopeId, kind: 'reflection', content: r.content, importance: r.importance, source: 'dream:reflection' });
    stats.reflections++;
  }
}

function journalLine(s: DreamStats): string {
  if (s.scopes === 0 && s.archived === 0) return 'Quiet night — nothing new to consolidate.';
  const parts = [
    `reviewed ${s.scopes} memory space${s.scopes === 1 ? '' : 's'}`,
    s.merged ? `merged ${s.merged} duplicate${s.merged === 1 ? '' : 's'}` : '',
    s.reflections ? `formed ${s.reflections} new insight${s.reflections === 1 ? '' : 's'}` : '',
    s.profilesRewritten ? `refreshed ${s.profilesRewritten} profile${s.profilesRewritten === 1 ? '' : 's'}` : '',
    s.archived ? `let go of ${s.archived} stale memor${s.archived === 1 ? 'y' : 'ies'}` : '',
  ].filter(Boolean);
  return `Last night I ${parts.join(', ')}.`;
}

export function lastDream(): { endedAt: number | null; summary: string | null } | null {
  const row = getDb().prepare('SELECT ended_at, summary FROM dream_journal WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT 1').get() as
    | { ended_at: number | null; summary: string | null }
    | undefined;
  return row ? { endedAt: row.ended_at, summary: row.summary } : null;
}
