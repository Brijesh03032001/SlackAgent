/**
 * Decision log — the team's institutional memory of *what was decided and why*.
 * Captured by 📌 reactions, the `log_decision` tool, or automatically spotted in conversations.
 * Each decision is also mirrored into long-term memory so it surfaces in recall.
 */
import { getDb, now } from '../db/index.js';
import { addMemory } from '../memory/store.js';
import { ftsQuery } from '../memory/store.js';

export interface Decision {
  id: number;
  channelId: string | null;
  title: string;
  rationale: string | null;
  decidedBy: string | null;
  permalink: string | null;
  status: 'active' | 'superseded' | 'reverted';
  createdAt: number;
}

interface Row {
  id: number;
  channel_id: string | null;
  title: string;
  rationale: string | null;
  decided_by: string | null;
  permalink: string | null;
  status: Decision['status'];
  created_at: number;
}

const fromRow = (r: Row): Decision => ({
  id: r.id,
  channelId: r.channel_id,
  title: r.title,
  rationale: r.rationale,
  decidedBy: r.decided_by,
  permalink: r.permalink,
  status: r.status,
  createdAt: r.created_at,
});

export async function logDecision(input: {
  channelId: string | null;
  isPrivate: boolean;
  title: string;
  rationale?: string;
  decidedBy?: string;
  permalink?: string;
  messageTs?: string;
  createdBy: string;
}): Promise<Decision> {
  const db = getDb();
  if (input.messageTs && input.channelId) {
    const existing = db.prepare('SELECT * FROM decisions WHERE channel_id = ? AND message_ts = ?').get(input.channelId, input.messageTs) as Row | undefined;
    if (existing) return fromRow(existing);
  }
  const id = Number(
    db
      .prepare(
        `INSERT INTO decisions(channel_id, title, rationale, decided_by, permalink, message_ts, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.channelId, input.title.slice(0, 500), input.rationale?.slice(0, 1500) ?? null, input.decidedBy ?? null, input.permalink ?? null, input.messageTs ?? null, input.createdBy, now())
      .lastInsertRowid,
  );
  const scope = input.isPrivate && input.channelId ? 'channel' : 'team';
  await addMemory({
    scope,
    scopeId: scope === 'channel' ? input.channelId! : 'global',
    kind: 'decision',
    content: `Decision${input.decidedBy ? ` (by ${input.decidedBy})` : ''}: ${input.title}${input.rationale ? ` — because ${input.rationale}` : ''}`,
    importance: 8,
    source: `decision:${id}`,
    sourceUrl: input.permalink,
    createdBy: input.createdBy,
  });
  return getDecision(id)!;
}

export function getDecision(id: number): Decision | null {
  const row = getDb().prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function searchDecisions(query: string, opts: { channelId?: string; limit?: number; visibleChannel?: (id: string | null) => boolean } = {}): Decision[] {
  const db = getDb();
  const match = ftsQuery(query);
  const rows = match
    ? (db
        .prepare(`SELECT d.* FROM decisions_fts f JOIN decisions d ON d.id = f.rowid WHERE decisions_fts MATCH ? ORDER BY bm25(decisions_fts) LIMIT 50`)
        .all(match) as Row[])
    : (db.prepare('SELECT * FROM decisions ORDER BY created_at DESC LIMIT 50').all() as Row[]);
  return rows
    .map(fromRow)
    .filter((d) => (!opts.channelId || d.channelId === opts.channelId) && (opts.visibleChannel?.(d.channelId) ?? true))
    .slice(0, opts.limit ?? 10);
}

export function recentDecisions(limit = 5): Decision[] {
  return (getDb().prepare(`SELECT * FROM decisions WHERE status = 'active' ORDER BY created_at DESC LIMIT ?`).all(limit) as Row[]).map(fromRow);
}

export function countDecisions(): number {
  return (getDb().prepare('SELECT COUNT(*) n FROM decisions').get() as { n: number }).n;
}
