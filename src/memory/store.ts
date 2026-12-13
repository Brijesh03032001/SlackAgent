/**
 * Long-term memory store.
 *
 * Design (borrowing the best ideas from Generative Agents, mem0, Zep/Graphiti and Letta):
 *  - Atomic memories with kind, importance and confidence.
 *  - Three privacy scopes: `user` (only that person), `channel` (only in that channel), `team` (everyone).
 *  - Hybrid recall: BM25 (FTS5) + vector similarity fused with Reciprocal Rank Fusion, then
 *    re-weighted by recency (per-kind half-life) and importance.
 *  - Bi-temporal history: an outdated fact is *invalidated* (invalid_at, superseded_by), not deleted,
 *    so the bot can explain what changed. Explicit "forget" requests hard-delete.
 *  - Secrets are redacted before anything is stored.
 */
import { randomUUID } from 'node:crypto';
import { blobToVec, getDb, now, vecToBlob } from '../db/index.js';
import { dot, embedOne, getEmbedder } from '../llm/embeddings.js';
import { redactSecrets } from '../security/redact.js';
import { tokenize } from '../tools/bm25.js';

export type MemoryScope = 'user' | 'channel' | 'team';
export type MemoryKind = 'fact' | 'preference' | 'event' | 'decision' | 'reflection' | 'procedure';
export const MEMORY_KINDS: MemoryKind[] = ['fact', 'preference', 'event', 'decision', 'reflection', 'procedure'];

export interface Memory {
  id: string;
  scope: MemoryScope;
  scopeId: string;
  kind: MemoryKind;
  content: string;
  importance: number;
  confidence: number;
  source: string | null;
  sourceUrl: string | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number | null;
  accessCount: number;
  validFrom: number;
  invalidAt: number | null;
  supersededBy: string | null;
  archived: boolean;
}

export interface Viewer {
  userId: string;
  channelId: string | null;
}

export interface ScoredMemory extends Memory {
  score: number;
}

interface Row {
  id: string;
  scope: MemoryScope;
  scope_id: string;
  kind: MemoryKind;
  content: string;
  importance: number;
  confidence: number;
  embedding: Buffer | null;
  source: string | null;
  source_url: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  last_accessed_at: number | null;
  access_count: number;
  valid_from: number;
  invalid_at: number | null;
  superseded_by: string | null;
  archived: number;
}

function fromRow(r: Row): Memory {
  return {
    id: r.id,
    scope: r.scope,
    scopeId: r.scope_id,
    kind: r.kind,
    content: r.content,
    importance: r.importance,
    confidence: r.confidence,
    source: r.source,
    sourceUrl: r.source_url,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastAccessedAt: r.last_accessed_at,
    accessCount: r.access_count,
    validFrom: r.valid_from,
    invalidAt: r.invalid_at,
    supersededBy: r.superseded_by,
    archived: Boolean(r.archived),
  };
}

const HALF_LIFE_DAYS: Record<MemoryKind, number> = {
  preference: 180,
  fact: 90,
  event: 14,
  decision: 120,
  reflection: 60,
  procedure: 365,
};

/** Final ranking score: relevance (RRF, normalised) + recency + importance. Pure — unit tested. */
export function scoreMemory(input: { relevance: number; ageDays: number; importance: number; kind: MemoryKind }): number {
  const recency = Math.pow(0.5, input.ageDays / HALF_LIFE_DAYS[input.kind]);
  const importance = Math.min(10, Math.max(1, input.importance)) / 10;
  return 0.6 * input.relevance + 0.2 * recency + 0.2 * importance;
}

/** Reciprocal Rank Fusion over several ranked id lists. */
export function rrf(rankings: string[][], k = 60): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankings) list.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)));
  return scores;
}

/** Build a safe FTS5 MATCH expression from free text (quoted tokens OR-ed together). */
export function ftsQuery(text: string): string | null {
  const tokens = [...new Set(tokenize(text))].slice(0, 24);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

function normalizeContent(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const VISIBLE_SQL = `archived = 0 AND invalid_at IS NULL AND (
  (scope = 'user' AND scope_id = @userId) OR (scope = 'channel' AND scope_id = @channelId) OR scope = 'team')`;

export interface NewMemory {
  scope: MemoryScope;
  scopeId: string;
  kind: MemoryKind;
  content: string;
  importance?: number;
  confidence?: number;
  source?: string;
  sourceUrl?: string;
  createdBy?: string;
}

export async function addMemory(input: NewMemory): Promise<Memory> {
  const db = getDb();
  const content = redactSecrets(input.content.trim()).slice(0, 1200);
  if (!content) throw new Error('Memory content is empty');

  // Exact-duplicate guard: reinforce instead of duplicating.
  const norm = normalizeContent(content);
  const sameScope = db
    .prepare(`SELECT * FROM memories WHERE scope = ? AND scope_id = ? AND archived = 0 AND invalid_at IS NULL ORDER BY updated_at DESC LIMIT 500`)
    .all(input.scope, input.scopeId) as Row[];
  const dup = sameScope.find((r) => normalizeContent(r.content) === norm);
  if (dup) {
    db.prepare('UPDATE memories SET importance = MIN(10, MAX(importance, ?)), updated_at = ? WHERE id = ?').run(input.importance ?? 5, now(), dup.id);
    return fromRow({ ...dup, updated_at: now() });
  }

  const vec = await embedOne(content);
  const id = `m_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const ts = now();
  db.prepare(
    `INSERT INTO memories (id, scope, scope_id, kind, content, importance, confidence, embedding, embedding_model, source, source_url, created_by, created_at, updated_at, valid_from)
     VALUES (@id, @scope, @scopeId, @kind, @content, @importance, @confidence, @embedding, @model, @source, @sourceUrl, @createdBy, @ts, @ts, @ts)`,
  ).run({
    id,
    scope: input.scope,
    scopeId: input.scopeId,
    kind: input.kind,
    content,
    importance: clamp(input.importance ?? 5, 1, 10),
    confidence: clamp(input.confidence ?? 0.8, 0, 1),
    embedding: vec ? vecToBlob(vec) : null,
    model: vec ? getEmbedder().model : null,
    source: input.source ?? null,
    sourceUrl: input.sourceUrl ?? null,
    createdBy: input.createdBy ?? null,
    ts,
  });
  return getMemory(id)!;
}

export function getMemory(id: string): Memory | null {
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Replace a fact with a newer version, keeping the old one as history. */
export async function supersedeMemory(oldId: string, content: string, patch: Partial<NewMemory> = {}): Promise<Memory | null> {
  const old = getMemory(oldId);
  if (!old || old.invalidAt) return null;
  const next = await addMemory({
    scope: patch.scope ?? old.scope,
    scopeId: patch.scopeId ?? old.scopeId,
    kind: patch.kind ?? old.kind,
    content,
    importance: patch.importance ?? old.importance,
    confidence: patch.confidence ?? old.confidence,
    source: patch.source ?? old.source ?? undefined,
    sourceUrl: patch.sourceUrl ?? old.sourceUrl ?? undefined,
    createdBy: patch.createdBy ?? old.createdBy ?? undefined,
  });
  if (next.id !== old.id) invalidateMemory(old.id, next.id);
  return next;
}

export function invalidateMemory(id: string, supersededBy: string | null = null): void {
  getDb().prepare('UPDATE memories SET invalid_at = ?, superseded_by = ?, updated_at = ? WHERE id = ? AND invalid_at IS NULL').run(now(), supersededBy, now(), id);
}

export function archiveMemory(id: string): void {
  getDb().prepare('UPDATE memories SET archived = 1, updated_at = ? WHERE id = ?').run(now(), id);
}

/** Hard delete (used for explicit "forget" requests — privacy over history). */
export function deleteMemory(id: string): boolean {
  return getDb().prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0;
}

export function deleteAllForUser(userId: string): number {
  return getDb().prepare(`DELETE FROM memories WHERE scope = 'user' AND scope_id = ?`).run(userId).changes;
}

export function canModify(memory: Memory, viewer: Viewer, isAdmin: boolean): boolean {
  if (isAdmin) return true;
  if (memory.scope === 'user') return memory.scopeId === viewer.userId;
  if (memory.scope === 'channel') return memory.scopeId === viewer.channelId;
  return memory.createdBy === viewer.userId;
}

export function isVisible(memory: Memory, viewer: Viewer): boolean {
  if (memory.archived || memory.invalidAt) return false;
  if (memory.scope === 'user') return memory.scopeId === viewer.userId;
  if (memory.scope === 'channel') return memory.scopeId === viewer.channelId;
  return true;
}

export interface SearchOptions {
  k?: number;
  kinds?: MemoryKind[];
  scopes?: MemoryScope[];
  /** Restrict personal (user-scope) memories to these kinds — used in shared channels. */
  userKinds?: MemoryKind[];
  minScore?: number;
}

/** Hybrid recall over the memories visible to `viewer`. */
export async function searchMemories(query: string, viewer: Viewer, opts: SearchOptions = {}): Promise<ScoredMemory[]> {
  const db = getDb();
  const k = opts.k ?? 8;
  const params = { userId: viewer.userId, channelId: viewer.channelId ?? '__none__' };
  const kindFilter = opts.kinds?.length ? `AND kind IN (${opts.kinds.map((x) => `'${x}'`).join(',')})` : '';
  const scopeFilter = opts.scopes?.length ? `AND scope IN (${opts.scopes.map((x) => `'${x}'`).join(',')})` : '';

  const userKindFilter = opts.userKinds ? `AND (scope != 'user' OR kind IN (${opts.userKinds.map((x) => `'${x}'`).join(',') || "''"}))` : '';
  const rows = db.prepare(`SELECT * FROM memories WHERE ${VISIBLE_SQL} ${kindFilter} ${scopeFilter} ${userKindFilter}`).all(params) as Row[];
  if (rows.length === 0) return [];
  const byId = new Map(rows.map((r) => [r.id, r]));

  // 1) keyword ranking
  const lexical: string[] = [];
  const match = ftsQuery(query);
  if (match) {
    const hits = db
      .prepare(`SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT 60`)
      .all(match) as { id: string }[];
    for (const h of hits) if (byId.has(h.id)) lexical.push(h.id);
  }

  // 2) semantic ranking
  const semantic: string[] = [];
  const semScore = new Map<string, number>();
  const qvec = await embedOne(query);
  if (qvec) {
    const scored: { id: string; s: number }[] = [];
    for (const r of rows) {
      const v = blobToVec(r.embedding);
      if (!v || v.length !== qvec.length) continue;
      const s = dot(qvec, v);
      semScore.set(r.id, s);
      if (s > 0.2) scored.push({ id: r.id, s });
    }
    scored.sort((a, b) => b.s - a.s);
    semantic.push(...scored.slice(0, 60).map((x) => x.id));
  }

  const fused = rrf([lexical, semantic]);
  const maxFused = Math.max(...fused.values(), 1e-9);
  const t = now();
  const results: ScoredMemory[] = [];
  for (const [id, f] of fused) {
    const r = byId.get(id)!;
    const anchor = Math.max(r.last_accessed_at ?? 0, r.updated_at);
    const ageDays = Math.max(0, (t - anchor) / 86400);
    // blend fused rank with raw cosine when available, so a single strong semantic hit isn't under-ranked
    const relevance = semScore.has(id) ? 0.5 * (f / maxFused) + 0.5 * Math.max(0, semScore.get(id)!) : f / maxFused;
    results.push({ ...fromRow(r), score: scoreMemory({ relevance, ageDays, importance: r.importance, kind: r.kind }) });
  }
  return results
    .filter((m) => m.score >= (opts.minScore ?? 0.25))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export function markAccessed(ids: string[]): void {
  if (!ids.length) return;
  const stmt = getDb().prepare('UPDATE memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE id = ?');
  const t = now();
  getDb().transaction(() => ids.forEach((id) => stmt.run(t, id)))();
}

export function listMemories(scope: MemoryScope, scopeId: string, opts: { limit?: number; includeInvalid?: boolean } = {}): Memory[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM memories WHERE scope = ? AND scope_id = ? AND archived = 0 ${opts.includeInvalid ? '' : 'AND invalid_at IS NULL'}
       ORDER BY importance DESC, updated_at DESC LIMIT ?`,
    )
    .all(scope, scopeId, opts.limit ?? 50) as Row[];
  return rows.map(fromRow);
}

/** Memories (valid or not) in a scope, used by the consolidator. Includes embeddings. */
export function scopeMemoriesWithVectors(scope: MemoryScope, scopeId: string): (Memory & { vector: Float32Array | null })[] {
  const rows = getDb()
    .prepare(`SELECT * FROM memories WHERE scope = ? AND scope_id = ? AND archived = 0 AND invalid_at IS NULL ORDER BY created_at`)
    .all(scope, scopeId) as Row[];
  return rows.map((r) => ({ ...fromRow(r), vector: blobToVec(r.embedding) }));
}

export function memoryStats(): { total: number; users: number; team: number; channels: number; invalidated: number } {
  const db = getDb();
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    total: one(`SELECT COUNT(*) n FROM memories WHERE archived = 0 AND invalid_at IS NULL`),
    users: one(`SELECT COUNT(DISTINCT scope_id) n FROM memories WHERE scope = 'user' AND archived = 0`),
    team: one(`SELECT COUNT(*) n FROM memories WHERE scope = 'team' AND archived = 0 AND invalid_at IS NULL`),
    channels: one(`SELECT COUNT(DISTINCT scope_id) n FROM memories WHERE scope = 'channel' AND archived = 0`),
    invalidated: one(`SELECT COUNT(*) n FROM memories WHERE invalid_at IS NOT NULL`),
  };
}

/** Re-embed memories that were stored while embeddings were unavailable. */
export async function backfillMemoryEmbeddings(limit = 200): Promise<number> {
  const db = getDb();
  const rows = db.prepare('SELECT id, content FROM memories WHERE embedding IS NULL AND archived = 0 LIMIT ?').all(limit) as { id: string; content: string }[];
  if (!rows.length) return 0;
  const vecs = await getEmbedder().embed(rows.map((r) => r.content));
  if (!vecs) return 0;
  const stmt = db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ?');
  db.transaction(() => rows.forEach((r, i) => stmt.run(vecToBlob(vecs[i]!), getEmbedder().model, r.id)))();
  return rows.length;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
