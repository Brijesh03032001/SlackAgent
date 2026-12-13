/**
 * Knowledge indexer: Slack messages → kb_messages → thread/window chunks → FTS5 + vectors.
 *
 *  - Live: every channel message the bot can see is stored immediately and its unit marked dirty;
 *    a worker re-chunks dirty units every ~45 s (micro-batching keeps embedding calls cheap).
 *  - Backfill: on startup and every INDEX_INTERVAL_MIN, channels the bot is a member of are
 *    caught up incrementally (and back INDEX_BACKFILL_DAYS on first run).
 *  - DMs are never indexed.
 */
import { config } from '../config/index.js';
import { getDb, now, vecToBlob } from '../db/index.js';
import { getEmbedder } from '../llm/embeddings.js';
import { createLogger, errMsg } from '../logger.js';
import { withUsageScope } from '../observability/usage.js';
import { getChannel, getUser, getWeb, listChannels } from '../slack/directory.js';
import { chunkDay, chunkThread, isIndexable, unitFor, type KbMessage } from './chunker.js';
import { vectorCache } from './vectors.js';

const log = createLogger('indexer');

interface SlackApiMessage {
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  subtype?: string;
  reply_count?: number;
}

const SKIP_SUBTYPES = new Set(['channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'channel_name', 'bot_add', 'bot_remove', 'pinned_item', 'tombstone', 'message_deleted']);

export function toKbMessage(channelId: string, m: SlackApiMessage): KbMessage | null {
  if (!m.ts || !m.text || (m.subtype && SKIP_SUBTYPES.has(m.subtype))) return null;
  if (!isIndexable(m.text)) return null;
  return {
    channelId,
    ts: m.ts,
    threadTs: m.thread_ts ?? null,
    userId: m.user ?? (m.bot_id ? `bot:${m.bot_id}` : null),
    text: m.text,
    replyCount: m.reply_count ?? 0,
  };
}

/** Store messages and mark their units dirty. Returns number stored. */
export function storeMessages(messages: KbMessage[]): number {
  if (!messages.length) return 0;
  const db = getDb();
  const upsert = db.prepare(
    `INSERT INTO kb_messages(channel_id, ts, thread_ts, user_id, text, reply_count) VALUES (@channelId, @ts, @threadTs, @userId, @text, @replyCount)
     ON CONFLICT(channel_id, ts) DO UPDATE SET text = excluded.text, thread_ts = excluded.thread_ts, reply_count = MAX(kb_messages.reply_count, excluded.reply_count)`,
  );
  const mark = db.prepare(`INSERT INTO kb_dirty(channel_id, unit, marked_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET marked_at = excluded.marked_at`);
  const bumpRoot = db.prepare(`UPDATE kb_messages SET reply_count = MAX(reply_count, 1) WHERE channel_id = ? AND ts = ?`);
  const getRoot = db.prepare(`SELECT ts FROM kb_messages WHERE channel_id = ? AND ts = ?`);
  db.transaction(() => {
    for (const m of messages) {
      upsert.run(m);
      mark.run(m.channelId, unitFor(m), now());
      // A reply turns its root into a thread: root leaves its day window.
      if (m.threadTs && m.threadTs !== m.ts && getRoot.get(m.channelId, m.threadTs)) {
        bumpRoot.run(m.channelId, m.threadTs);
        mark.run(m.channelId, `d:${new Date(Number.parseFloat(m.threadTs) * 1000).toISOString().slice(0, 10)}`, now());
      }
    }
  })();
  return messages.length;
}

export function deleteMessage(channelId: string, ts: string): void {
  const db = getDb();
  const row = db.prepare('SELECT ts, thread_ts, reply_count FROM kb_messages WHERE channel_id = ? AND ts = ?').get(channelId, ts) as
    | { ts: string; thread_ts: string | null; reply_count: number }
    | undefined;
  if (!row) return;
  db.prepare('DELETE FROM kb_messages WHERE channel_id = ? AND ts = ?').run(channelId, ts);
  db.prepare(`INSERT INTO kb_dirty(channel_id, unit, marked_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET marked_at = excluded.marked_at`).run(
    channelId,
    unitFor({ ts: row.ts, threadTs: row.thread_ts, replyCount: row.reply_count }),
    now(),
  );
}

async function namesFor(userIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const id of new Set(userIds)) {
    if (id.startsWith('bot:')) names.set(id, 'bot');
    else names.set(id, (await getUser(id))?.realName ?? id);
  }
  return names;
}

let processing = false;

/** Rebuild chunks for dirty units (billed as indexing). */
export function processDirty(maxUnits = 200): Promise<number> {
  return withUsageScope({ purpose: 'index', userId: null, runId: null, exempt: false }, () => processDirtyInScope(maxUnits));
}

async function processDirtyInScope(maxUnits = 200): Promise<number> {
  if (processing) return 0;
  processing = true;
  const db = getDb();
  try {
    const dirty = db.prepare('SELECT channel_id, unit FROM kb_dirty ORDER BY marked_at LIMIT ?').all(maxUnits) as { channel_id: string; unit: string }[];
    if (!dirty.length) return 0;
    let rebuilt = 0;
    for (const d of dirty) {
      try {
        await rebuildUnit(d.channel_id, d.unit);
        db.prepare('DELETE FROM kb_dirty WHERE channel_id = ? AND unit = ?').run(d.channel_id, d.unit);
        rebuilt++;
      } catch (error) {
        log.warn(`Failed to rebuild ${d.channel_id}/${d.unit}: ${errMsg(error)}`);
      }
    }
    await embedPending();
    return rebuilt;
  } finally {
    processing = false;
  }
}

async function rebuildUnit(channelId: string, unit: string): Promise<void> {
  const db = getDb();
  const meta = await channelMeta(channelId);
  let msgs: KbMessage[];
  if (unit.startsWith('t:')) {
    const threadTs = unit.slice(2);
    msgs = (db.prepare('SELECT * FROM kb_messages WHERE channel_id = ? AND (ts = ? OR thread_ts = ?)').all(channelId, threadTs, threadTs) as Row[]).map(fromRow);
  } else {
    const day = unit.slice(2);
    const start = Date.parse(`${day}T00:00:00Z`) / 1000;
    const end = start + 86400;
    msgs = (
      db
        .prepare(
          `SELECT * FROM kb_messages WHERE channel_id = ? AND CAST(ts AS REAL) >= ? AND CAST(ts AS REAL) < ?
           AND (thread_ts IS NULL OR thread_ts = ts) AND reply_count = 0`,
        )
        .all(channelId, start, end) as Row[]
    ).map(fromRow);
  }
  const names = await namesFor(msgs.map((m) => m.userId).filter((u): u is string => Boolean(u)));
  const drafts = unit.startsWith('t:') ? chunkThread(channelId, meta.name, unit.slice(2), msgs, names) : chunkDay(channelId, meta.name, unit.slice(2), msgs, names);

  const existing = new Map(
    (db.prepare('SELECT id, content_hash FROM kb_chunks WHERE channel_id = ? AND unit = ?').all(channelId, unit) as { id: string; content_hash: string }[]).map((r) => [r.id, r.content_hash]),
  );
  const keep = new Set(drafts.map((d) => d.id));
  db.transaction(() => {
    for (const [id] of existing) {
      if (!keep.has(id)) {
        db.prepare('DELETE FROM kb_chunks WHERE id = ?').run(id);
        vectorCache.remove(id);
      }
    }
    for (const d of drafts) {
      if (existing.get(d.id) === d.contentHash) continue;
      db.prepare(
        `INSERT INTO kb_chunks(id, channel_id, channel_name, is_private, unit, thread_ts, ts_start, ts_end, user_ids, header, text, msg_count, content_hash, embedding, embedding_model, updated_at)
         VALUES (@id, @channelId, @channelName, @isPrivate, @unit, @threadTs, @tsStart, @tsEnd, @userIds, @header, @text, @msgCount, @contentHash, NULL, NULL, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET channel_name = excluded.channel_name, is_private = excluded.is_private, ts_start = excluded.ts_start, ts_end = excluded.ts_end,
           user_ids = excluded.user_ids, header = excluded.header, text = excluded.text, msg_count = excluded.msg_count, content_hash = excluded.content_hash,
           embedding = NULL, embedding_model = NULL, updated_at = excluded.updated_at`,
      ).run({ ...d, channelName: meta.name, isPrivate: meta.isPrivate ? 1 : 0, userIds: JSON.stringify(d.userIds), updatedAt: now() });
      vectorCache.remove(d.id);
    }
  })();
}

/** Embed chunks that don't have a vector yet; also retries after an embedding outage (billed as indexing). */
export function embedPending(limit = 500): Promise<number> {
  return withUsageScope({ purpose: 'index', userId: null, runId: null, exempt: false }, () => embedPendingInScope(limit));
}

async function embedPendingInScope(limit = 500): Promise<number> {
  const embedder = getEmbedder();
  if (!embedder.available()) return 0;
  const db = getDb();
  const rows = db.prepare('SELECT id, header, text FROM kb_chunks WHERE embedding IS NULL LIMIT ?').all(limit) as { id: string; header: string; text: string }[];
  if (!rows.length) return 0;
  const vecs = await embedder.embed(rows.map((r) => `${r.header}\n${r.text}`));
  if (!vecs) return 0;
  const stmt = db.prepare('UPDATE kb_chunks SET embedding = ?, embedding_model = ? WHERE id = ?');
  db.transaction(() => rows.forEach((r, i) => stmt.run(vecToBlob(vecs[i]!), embedder.model, r.id)))();
  rows.forEach((r, i) => vectorCache.upsert(r.id, vecs[i]!));
  return rows.length;
}

interface Row {
  channel_id: string;
  ts: string;
  thread_ts: string | null;
  user_id: string | null;
  text: string;
  reply_count: number;
}

function fromRow(r: Row): KbMessage {
  return { channelId: r.channel_id, ts: r.ts, threadTs: r.thread_ts, userId: r.user_id, text: r.text, replyCount: r.reply_count };
}

async function channelMeta(channelId: string): Promise<{ name: string; isPrivate: boolean }> {
  const row = getDb().prepare('SELECT name, is_private FROM kb_channels WHERE channel_id = ?').get(channelId) as { name: string | null; is_private: number } | undefined;
  if (row?.name) return { name: row.name, isPrivate: Boolean(row.is_private) };
  const ch = await getChannel(channelId);
  const meta = { name: ch?.name ?? channelId, isPrivate: ch?.isPrivate ?? true };
  getDb()
    .prepare(
      `INSERT INTO kb_channels(channel_id, name, is_private, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET name = excluded.name, is_private = excluded.is_private, updated_at = excluded.updated_at`,
    )
    .run(channelId, meta.name, meta.isPrivate ? 1 : 0, now());
  return meta;
}

/** Catch up every channel the bot is a member of (billed as indexing). */
export function backfillAll(opts: { maxPagesPerChannel?: number } = {}): Promise<{ channels: number; messages: number }> {
  return withUsageScope({ purpose: 'index', userId: null, runId: null, exempt: false }, () => backfillAllInScope(opts));
}

async function backfillAllInScope(opts: { maxPagesPerChannel?: number } = {}): Promise<{ channels: number; messages: number }> {
  const web = getWeb();
  if (!web) return { channels: 0, messages: 0 };
  const db = getDb();
  const channels = (await listChannels(true)).filter((c) => c.isMember && !c.isArchived);
  let total = 0;
  for (const ch of channels) {
    try {
      db.prepare(
        `INSERT INTO kb_channels(channel_id, name, is_private, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET name = excluded.name, is_private = excluded.is_private, updated_at = excluded.updated_at`,
      ).run(ch.id, ch.name, ch.isPrivate ? 1 : 0, now());
      const state = db.prepare('SELECT latest_ts FROM kb_channels WHERE channel_id = ?').get(ch.id) as { latest_ts: string | null };
      const oldest = state.latest_ts ?? String(Math.floor(Date.now() / 1000) - config.features.indexBackfillDays * 86400);
      const stored = await backfillChannel(ch.id, oldest, opts.maxPagesPerChannel ?? 20);
      total += stored;
    } catch (error) {
      log.warn(`Backfill failed for #${ch.name}: ${errMsg(error)}`);
    }
  }
  if (total) log.info(`Backfill stored ${total} messages from ${channels.length} channels`);
  await processDirty(2000);
  return { channels: channels.length, messages: total };
}

async function backfillChannel(channelId: string, oldest: string, maxPages: number): Promise<number> {
  const web = getWeb()!;
  const db = getDb();
  let cursor: string | undefined;
  let latest = oldest;
  let stored = 0;
  for (let page = 0; page < maxPages; page++) {
    const res = await web.conversations.history({ channel: channelId, oldest, limit: 200, cursor, inclusive: false });
    const msgs = (res.messages ?? []) as SlackApiMessage[];
    const batch: KbMessage[] = [];
    for (const m of msgs) {
      const kb = toKbMessage(channelId, m);
      if (kb) batch.push(kb);
      if (m.ts && Number.parseFloat(m.ts) > Number.parseFloat(latest)) latest = m.ts;
      if ((m.reply_count ?? 0) > 0 && m.ts) {
        const replies = await fetchReplies(channelId, m.ts);
        batch.push(...replies);
      }
    }
    stored += storeMessages(batch);
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  db.prepare('UPDATE kb_channels SET latest_ts = ?, backfilled = 1, updated_at = ? WHERE channel_id = ?').run(latest, now(), channelId);
  return stored;
}

async function fetchReplies(channelId: string, threadTs: string): Promise<KbMessage[]> {
  const web = getWeb()!;
  const out: KbMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await web.conversations.replies({ channel: channelId, ts: threadTs, limit: 200, cursor });
    for (const m of (res.messages ?? []) as SlackApiMessage[]) {
      if (m.ts === threadTs) continue;
      const kb = toKbMessage(channelId, m);
      if (kb) out.push(kb);
    }
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  return out;
}

let timers: NodeJS.Timeout[] = [];

export function startIndexer(): void {
  if (!config.features.knowledge) return;
  void backfillAll().catch((e) => log.warn(`Initial backfill failed: ${errMsg(e)}`));
  timers.push(setInterval(() => void processDirty().catch((e) => log.warn(errMsg(e))), 45_000));
  timers.push(setInterval(() => void backfillAll().catch((e) => log.warn(errMsg(e))), Math.max(5 * 60_000, config.features.indexIntervalMs)));
  timers.forEach((t) => t.unref?.());
}

export function stopIndexer(): void {
  timers.forEach(clearInterval);
  timers = [];
}

export function knowledgeStats(): { chunks: number; messages: number; channels: number; embedded: number } {
  const db = getDb();
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    chunks: one('SELECT COUNT(*) n FROM kb_chunks'),
    messages: one('SELECT COUNT(*) n FROM kb_messages'),
    channels: one('SELECT COUNT(DISTINCT channel_id) n FROM kb_chunks'),
    embedded: one('SELECT COUNT(*) n FROM kb_chunks WHERE embedding IS NOT NULL'),
  };
}
