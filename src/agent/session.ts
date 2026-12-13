/**
 * Conversation sessions + working-memory management.
 *
 * Session ids:
 *   dm:<user>                — top-level DM conversation
 *   thread:<channel>:<ts>    — any thread (channel threads, DM threads, assistant threads)
 *   cli:<user>               — local terminal chat
 *
 * When history outgrows the context budget it is *compacted*: older turns are folded into a
 * rolling summary (kept on the session), and — before they leave the window — handed to the memory
 * extractor so nothing important is lost ("pre-compaction memory flush").
 */
import { config } from '../config/index.js';
import { withUsageScope } from '../observability/usage.js';
import { getDb, now } from '../db/index.js';
import { getLLM } from '../llm/client.js';
import { estimateTokens } from '../llm/tokens.js';
import type { ChatMessage } from '../llm/types.js';
import { createLogger, errMsg } from '../logger.js';
import { scheduleExtraction, type Exchange } from '../memory/extractor.js';

const log = createLogger('session');

export interface Session {
  id: string;
  kind: 'dm' | 'thread' | 'cli' | 'routine';
  userId: string | null;
  channelId: string | null;
  threadTs: string | null;
  summary: string | null;
  summarizedUpto: number;
}

export interface StoredMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  userId: string | null;
}

export function sessionIdFor(opts: { userId: string; channelId: string | null; threadTs: string | null; surface: 'slack' | 'cli' }): string {
  if (opts.surface === 'cli') return `cli:${opts.userId}`;
  if (opts.threadTs && opts.channelId) return `thread:${opts.channelId}:${opts.threadTs}`;
  return `dm:${opts.userId}`;
}

export function getOrCreateSession(id: string, init: { userId: string | null; channelId: string | null; threadTs: string | null }): Session {
  const db = getDb();
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | { id: string; kind: Session['kind']; user_id: string | null; channel_id: string | null; thread_ts: string | null; summary: string | null; summarized_upto: number }
    | undefined;
  if (row) {
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now(), id);
    return { id, kind: row.kind, userId: row.user_id, channelId: row.channel_id, threadTs: row.thread_ts, summary: row.summary, summarizedUpto: row.summarized_upto };
  }
  const kind = id.split(':')[0] as Session['kind'];
  db.prepare('INSERT INTO sessions(id, kind, user_id, channel_id, thread_ts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    kind,
    init.userId,
    init.channelId,
    init.threadTs,
    now(),
    now(),
  );
  return { id, kind, userId: init.userId, channelId: init.channelId, threadTs: init.threadTs, summary: null, summarizedUpto: 0 };
}

export function sessionExists(id: string): boolean {
  return Boolean(getDb().prepare('SELECT 1 FROM sessions WHERE id = ?').get(id));
}

export function appendMessage(sessionId: string, role: 'user' | 'assistant', content: string, userId: string | null, runId: string | null): void {
  getDb().prepare('INSERT INTO messages(session_id, role, content, user_id, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(sessionId, role, content, userId, runId, now());
}

export function resetSession(sessionId: string): void {
  const db = getDb();
  db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
  db.prepare('UPDATE sessions SET summary = NULL, summarized_upto = 0 WHERE id = ?').run(sessionId);
}

function unsummarized(session: Session): StoredMessage[] {
  return (
    getDb()
      .prepare('SELECT id, role, content, user_id FROM messages WHERE session_id = ? AND id > ? ORDER BY id')
      .all(session.id, session.summarizedUpto) as { id: number; role: 'user' | 'assistant'; content: string; user_id: string | null }[]
  ).map((r) => ({ id: r.id, role: r.role, content: r.content, userId: r.user_id }));
}

/**
 * Returns the history to send to the model, compacting first if it exceeds the budget.
 * `budget` is in (estimated) tokens for the history portion only.
 */
export async function loadHistory(
  session: Session,
  budget: number,
  meta: { userName: string; channelName: string | null; isDM: boolean; isPrivateChannel?: boolean },
): Promise<{ summary: string | null; messages: ChatMessage[] }> {
  let msgs = unsummarized(session);
  const total = msgs.reduce((s, m) => s + estimateTokens(m.content) + 4, 0);

  if (total > budget && msgs.length > 6) {
    // keep the most recent ~40% of the budget verbatim, summarize the rest
    let keepTokens = 0;
    let cut = msgs.length;
    while (cut > 2 && keepTokens + estimateTokens(msgs[cut - 1]!.content) < budget * 0.4) {
      cut--;
      keepTokens += estimateTokens(msgs[cut]!.content) + 4;
    }
    // never start the kept window on an assistant message
    while (cut < msgs.length && msgs[cut]!.role === 'assistant') cut++;
    const toFold = msgs.slice(0, cut);
    try {
      const summary = await summarize(session.summary, toFold, meta);
      const upto = toFold[toFold.length - 1]!.id;
      getDb().prepare('UPDATE sessions SET summary = ?, summarized_upto = ? WHERE id = ?').run(summary, upto, session.id);
      session.summary = summary;
      session.summarizedUpto = upto;
      flushToMemory(session, toFold, meta);
      msgs = msgs.slice(cut);
      log.info(`Compacted ${toFold.length} messages in ${session.id}`);
    } catch (error) {
      log.warn(`Compaction failed (${errMsg(error)}); truncating instead`);
      msgs = msgs.slice(cut);
    }
  }

  return {
    summary: session.summary,
    messages: msgs.map((m) => ({ role: m.role, content: m.content }) as ChatMessage),
  };
}

/** History compaction happens during a person's turn; it keeps their scope, tagged as compaction. */
function summarize(previous: string | null, msgs: StoredMessage[], meta: { userName: string }): Promise<string> {
  return withUsageScope({ purpose: 'compaction' }, () => summarizeInScope(previous, msgs, meta));
}

async function summarizeInScope(previous: string | null, msgs: StoredMessage[], meta: { userName: string }): Promise<string> {
  const transcript = msgs.map((m) => `${m.role === 'user' ? meta.userName : config.botName}: ${m.content.slice(0, 3000)}`).join('\n');
  const result = await getLLM().chat({
    model: config.llm.fastModel,
    maxTokens: 900,
    temperature: 0,
    messages: [
      {
        role: 'system',
        content:
          'Summarize this conversation for your own future reference. Keep: the goal, key facts and numbers, decisions, open questions, commitments, and anything the user asked you to remember. Be dense; max ~250 words.',
      },
      { role: 'user', content: `${previous ? `Earlier summary:\n${previous}\n\n` : ''}New messages:\n${transcript}` },
    ],
  });
  return result.text.trim();
}

function flushToMemory(session: Session, msgs: StoredMessage[], meta: { userName: string; channelName: string | null; isDM: boolean; isPrivateChannel?: boolean }): void {
  if (!session.userId) return;
  const exchanges: Exchange[] = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]!.role === 'user') exchanges.push({ user: msgs[i]!.content, assistant: msgs[i + 1]?.role === 'assistant' ? msgs[i + 1]!.content : '' });
  }
  scheduleExtraction({
    sessionId: `${session.id}#flush`,
    userId: session.userId,
    userName: meta.userName,
    channelId: session.channelId,
    channelName: meta.channelName,
    isDM: meta.isDM,
    isPrivateChannel: meta.isPrivateChannel,
    exchanges,
  });
}

export function cleanupSessions(maxAgeDays = 30): number {
  return getDb().prepare('DELETE FROM sessions WHERE updated_at < ?').run(now() - maxAgeDays * 86400).changes;
}
