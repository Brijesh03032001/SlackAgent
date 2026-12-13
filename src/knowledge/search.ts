/**
 * Hybrid knowledge search over indexed Slack conversations.
 *
 *   query ─┬─ BM25 (FTS5, header weighted)  ─┐
 *          └─ vector (cosine, in-memory)    ─┴─ RRF fusion → recency boost → reranker → top-k
 *
 * Privacy: private-channel chunks are only returned to members of that channel.
 */
import { getDb, now } from '../db/index.js';
import { embedOne } from '../llm/embeddings.js';
import { rerank } from '../llm/rerank.js';
import { rrf, ftsQuery } from '../memory/store.js';
import { permalinkFor } from '../slack/directory.js';
import { vectorCache } from './vectors.js';

export interface KnowledgeHit {
  id: string;
  channelId: string;
  channelName: string;
  header: string;
  text: string;
  threadTs: string | null;
  tsStart: string;
  tsEnd: string;
  userIds: string[];
  permalink?: string;
  score: number;
  rerankScore?: number;
}

export interface KnowledgeQuery {
  query: string;
  /** Private channels the asker belongs to; 'all' skips the privacy filter (local CLI only). */
  privateAccess: Set<string> | 'all';
  channelId?: string;
  userId?: string;
  sinceDays?: number;
  limit?: number;
  rerank?: boolean;
  signal?: AbortSignal;
}

interface ChunkRow {
  id: string;
  channel_id: string;
  channel_name: string | null;
  is_private: number;
  header: string;
  text: string;
  thread_ts: string | null;
  ts_start: string;
  ts_end: string;
  user_ids: string;
}

export async function searchKnowledge(q: KnowledgeQuery): Promise<KnowledgeHit[]> {
  const db = getDb();
  const limit = q.limit ?? 8;
  const filters: string[] = [];
  const params: Record<string, unknown> = {};
  if (q.channelId) {
    filters.push('c.channel_id = @channelId');
    params.channelId = q.channelId;
  }
  if (q.userId) {
    filters.push(`c.user_ids LIKE @userLike`);
    params.userLike = `%"${q.userId}"%`;
  }
  if (q.sinceDays) {
    filters.push('CAST(c.ts_end AS REAL) >= @since');
    params.since = now() - q.sinceDays * 86400;
  }
  const where = filters.length ? `AND ${filters.join(' AND ')}` : '';

  const allowed = (row: { channel_id: string; is_private: number }) =>
    q.privateAccess === 'all' || !row.is_private || q.privateAccess.has(row.channel_id);

  // Lexical
  const lexical: string[] = [];
  const match = ftsQuery(q.query);
  if (match) {
    const rows = db
      .prepare(
        `SELECT c.id, c.channel_id, c.is_private FROM kb_fts f JOIN kb_chunks c ON c.rowid = f.rowid
         WHERE kb_fts MATCH @match ${where} ORDER BY bm25(kb_fts, 2.0, 1.0) LIMIT 60`,
      )
      .all({ ...params, match }) as { id: string; channel_id: string; is_private: number }[];
    for (const r of rows) if (allowed(r)) lexical.push(r.id);
  }

  // Semantic
  const semantic: string[] = [];
  const qvec = await embedOne(q.query);
  if (qvec) {
    const meta = new Map(
      (db.prepare(`SELECT c.id, c.channel_id, c.is_private FROM kb_chunks c WHERE c.embedding IS NOT NULL ${where}`).all(params) as {
        id: string;
        channel_id: string;
        is_private: number;
      }[]).map((r) => [r.id, r]),
    );
    for (const hit of vectorCache.search(qvec, 60, (id) => {
      const m = meta.get(id);
      return Boolean(m && allowed(m));
    })) {
      if (hit.score > 0.15) semantic.push(hit.id);
    }
  }

  const fused = rrf([lexical, semantic]);
  if (fused.size === 0) return [];
  const ids = [...fused.keys()];
  const rows = db.prepare(`SELECT * FROM kb_chunks WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as ChunkRow[];
  const t = now();
  let hits: KnowledgeHit[] = rows.map((r) => {
    const ageDays = Math.max(0, (t - Number.parseFloat(r.ts_end)) / 86400);
    const recency = Math.pow(0.5, ageDays / 180);
    return {
      id: r.id,
      channelId: r.channel_id,
      channelName: r.channel_name ?? r.channel_id,
      header: r.header,
      text: r.text,
      threadTs: r.thread_ts,
      tsStart: r.ts_start,
      tsEnd: r.ts_end,
      userIds: JSON.parse(r.user_ids) as string[],
      score: (fused.get(r.id) ?? 0) * (0.85 + 0.15 * recency),
    };
  });
  hits.sort((a, b) => b.score - a.score);
  hits = hits.slice(0, 40);

  if (q.rerank !== false && hits.length > 1) {
    const ranked = await rerank(q.query, hits.map((h) => `${h.header}\n${h.text}`), Math.min(limit * 2, hits.length), q.signal);
    if (ranked) {
      hits = ranked.map((r) => ({ ...hits[r.index]!, rerankScore: r.score }));
    }
  }

  return hits.slice(0, limit).map((h) => ({ ...h, permalink: permalinkFor(h.channelId, h.tsStart, h.threadTs) }));
}

export function formatHits(hits: KnowledgeHit[], maxCharsEach = 900): string {
  return hits
    .map((h, i) => {
      const body = h.text.length > maxCharsEach ? `${h.text.slice(0, maxCharsEach)}…` : h.text;
      return `[${i + 1}] ${h.header}${h.permalink ? ` — ${h.permalink}` : ''}\n${body}`;
    })
    .join('\n\n');
}
