/**
 * SQLite storage (better-sqlite3) — one local file holds sessions, memories,
 * the knowledge index (FTS5 + vectors), routines, traces and settings.
 *
 * Schema changes are versioned with `PRAGMA user_version`; add a new entry to
 * MIGRATIONS (never edit an old one).
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  // v1 — initial schema
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    user_id TEXT,
    channel_id TEXT,
    thread_ts TEXT,
    summary TEXT,
    summarized_upto INTEGER NOT NULL DEFAULT 0,
    meta TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    user_id TEXT,
    run_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_messages_session ON messages(session_id, id);

  CREATE TABLE memory_blocks (
    scope TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    label TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    char_limit INTEGER NOT NULL DEFAULT 1500,
    updated_by TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, scope_id, label)
  );

  CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    importance REAL NOT NULL DEFAULT 5,
    confidence REAL NOT NULL DEFAULT 0.8,
    embedding BLOB,
    embedding_model TEXT,
    source TEXT,
    source_url TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_accessed_at INTEGER,
    access_count INTEGER NOT NULL DEFAULT 0,
    valid_from INTEGER NOT NULL,
    invalid_at INTEGER,
    superseded_by TEXT,
    archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_memories_scope ON memories(scope, scope_id, archived, invalid_at);
  CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid', tokenize='porter unicode61');
  CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
  END;
  CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  END;
  CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
  END;

  CREATE TABLE kb_messages (
    channel_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    thread_ts TEXT,
    user_id TEXT,
    text TEXT NOT NULL,
    reply_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel_id, ts)
  );
  CREATE INDEX idx_kb_messages_thread ON kb_messages(channel_id, thread_ts);

  CREATE TABLE kb_chunks (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    channel_name TEXT,
    is_private INTEGER NOT NULL DEFAULT 0,
    unit TEXT NOT NULL,
    thread_ts TEXT,
    ts_start TEXT NOT NULL,
    ts_end TEXT NOT NULL,
    user_ids TEXT NOT NULL DEFAULT '[]',
    header TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    msg_count INTEGER NOT NULL DEFAULT 1,
    content_hash TEXT NOT NULL,
    embedding BLOB,
    embedding_model TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_kb_chunks_unit ON kb_chunks(channel_id, unit);
  CREATE VIRTUAL TABLE kb_fts USING fts5(header, text, content='kb_chunks', content_rowid='rowid', tokenize='porter unicode61');
  CREATE TRIGGER kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
    INSERT INTO kb_fts(rowid, header, text) VALUES (new.rowid, new.header, new.text);
  END;
  CREATE TRIGGER kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
    INSERT INTO kb_fts(kb_fts, rowid, header, text) VALUES ('delete', old.rowid, old.header, old.text);
  END;
  CREATE TRIGGER kb_chunks_au AFTER UPDATE OF header, text ON kb_chunks BEGIN
    INSERT INTO kb_fts(kb_fts, rowid, header, text) VALUES ('delete', old.rowid, old.header, old.text);
    INSERT INTO kb_fts(rowid, header, text) VALUES (new.rowid, new.header, new.text);
  END;

  CREATE TABLE kb_dirty (
    channel_id TEXT NOT NULL,
    unit TEXT NOT NULL,
    marked_at INTEGER NOT NULL,
    PRIMARY KEY (channel_id, unit)
  );

  CREATE TABLE kb_channels (
    channel_id TEXT PRIMARY KEY,
    name TEXT,
    is_private INTEGER NOT NULL DEFAULT 0,
    latest_ts TEXT,
    backfilled INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE embedding_cache (
    hash TEXT NOT NULL,
    model TEXT NOT NULL,
    vector BLOB NOT NULL,
    PRIMARY KEY (hash, model)
  );

  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT,
    title TEXT NOT NULL,
    rationale TEXT,
    decided_by TEXT,
    permalink TEXT,
    message_ts TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE decisions_fts USING fts5(title, rationale, content='decisions', content_rowid='id', tokenize='porter unicode61');
  CREATE TRIGGER decisions_ai AFTER INSERT ON decisions BEGIN
    INSERT INTO decisions_fts(rowid, title, rationale) VALUES (new.id, new.title, coalesce(new.rationale, ''));
  END;
  CREATE TRIGGER decisions_ad AFTER DELETE ON decisions BEGIN
    INSERT INTO decisions_fts(decisions_fts, rowid, title, rationale) VALUES ('delete', old.id, old.title, coalesce(old.rationale, ''));
  END;

  CREATE TABLE routines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_ts TEXT,
    prompt TEXT NOT NULL,
    cron TEXT,
    run_at INTEGER,
    timezone TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    last_run_at INTEGER,
    last_result TEXT,
    run_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    session_id TEXT,
    user_id TEXT,
    channel_id TEXT,
    trigger TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,
    input TEXT,
    output TEXT,
    steps INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    memories_used INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE INDEX idx_runs_user ON runs(user_id, started_at);

  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT,
    detail TEXT,
    duration_ms INTEGER,
    tokens INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_run_events_run ON run_events(run_id, id);

  CREATE TABLE feedback (
    run_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    comment TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, user_id)
  );

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    user_id TEXT,
    tool TEXT NOT NULL,
    summary TEXT,
    status TEXT NOT NULL,
    decided_by TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );

  CREATE TABLE pairing_codes (
    code TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE approved_users (
    user_id TEXT PRIMARY KEY,
    approved_by TEXT,
    approved_at INTEGER NOT NULL
  );

  CREATE TABLE user_prefs (
    user_id TEXT PRIMARY KEY,
    incognito INTEGER NOT NULL DEFAULT 0,
    last_catchup_at INTEGER,
    data TEXT
  );

  CREATE TABLE channel_settings (
    channel_id TEXT PRIMARY KEY,
    ambient INTEGER NOT NULL DEFAULT 0,
    data TEXT
  );

  CREATE TABLE dream_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    stats TEXT,
    summary TEXT
  );

  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // v2 — spend ledger: one row per model call (chat, embeddings, rerank), with cost from CreateAI
  `
  CREATE TABLE llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    day TEXT NOT NULL,
    purpose TEXT NOT NULL,
    model TEXT NOT NULL,
    user_id TEXT,
    channel_id TEXT,
    run_id TEXT,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX llm_usage_day ON llm_usage(day);
  CREATE INDEX llm_usage_user_day ON llm_usage(user_id, day);
  CREATE INDEX llm_usage_run ON llm_usage(run_id);
  ALTER TABLE runs ADD COLUMN cost_usd REAL;
  `,
];

let instance: DB | null = null;

export function openDatabase(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

export function migrate(db: DB): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

/** Initialise the process-wide database (idempotent). */
export function initDb(path: string): DB {
  if (!instance) instance = openDatabase(path);
  return instance;
}

/** Replace the process-wide database (used by tests). */
export function setDb(db: DB): void {
  instance = db;
}

export function getDb(): DB {
  if (!instance) throw new Error('Database not initialised — call initDb() first');
  return instance;
}

export function closeDb(): void {
  instance?.close();
  instance = null;
}

export const now = (): number => Math.floor(Date.now() / 1000);

export function kvGet(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function kvSet(key: string, value: string): void {
  getDb().prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** Float32 vector <-> BLOB helpers (copy to guarantee 4-byte alignment). */
export function vecToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function blobToVec(blob: Buffer | null | undefined): Float32Array | null {
  if (!blob || blob.byteLength === 0) return null;
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}
