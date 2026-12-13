/**
 * Thread-aware, contextual chunking of Slack conversations.
 *
 * Instead of embedding single messages (which lose context — "yes, let's do that"), we embed
 * *conversations*:
 *   - a thread (root + replies) is one unit, split only if long;
 *   - un-threaded messages are grouped into time windows (gap < 20 min) per day.
 * Each chunk gets a header ("#eng · 2026-03-04 · Alice, Bob · thread") that is embedded with the text
 * — a cheap form of Anthropic's "contextual retrieval".
 */
import { createHash } from 'node:crypto';
import { decodeSlack } from '../slack/directory.js';

export interface KbMessage {
  channelId: string;
  ts: string;
  threadTs: string | null;
  userId: string | null;
  text: string;
  replyCount: number;
}

export interface ChunkDraft {
  id: string;
  channelId: string;
  unit: string;
  threadTs: string | null;
  tsStart: string;
  tsEnd: string;
  userIds: string[];
  header: string;
  text: string;
  msgCount: number;
  contentHash: string;
}

const MAX_CHUNK_CHARS = 2000;
const WINDOW_GAP_SEC = 20 * 60;
const WINDOW_MAX_CHARS = 1800;

export function dayOf(ts: string): string {
  return new Date(Number.parseFloat(ts) * 1000).toISOString().slice(0, 10);
}

/** Which index unit a message belongs to. Thread replies and thread roots → thread unit; others → day window. */
export function unitFor(msg: { ts: string; threadTs: string | null; replyCount: number }): string {
  if (msg.threadTs && msg.threadTs !== msg.ts) return `t:${msg.threadTs}`;
  if (msg.replyCount > 0) return `t:${msg.ts}`;
  return `d:${dayOf(msg.ts)}`;
}

function line(msg: KbMessage, names: Map<string, string>): string {
  const who = msg.userId ? names.get(msg.userId) ?? msg.userId : 'someone';
  return `${who}: ${decodeSlack(msg.text, names).replace(/\s+/g, ' ').trim()}`;
}

function header(channelName: string, msgs: KbMessage[], names: Map<string, string>, isThread: boolean): string {
  const people = [...new Set(msgs.map((m) => (m.userId ? names.get(m.userId) ?? m.userId : null)).filter(Boolean))].slice(0, 6);
  return [`#${channelName}`, dayOf(msgs[0]!.ts), people.join(', '), isThread ? 'thread' : ''].filter(Boolean).join(' · ');
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

function draft(channelId: string, channelName: string, unit: string, part: string, msgs: KbMessage[], lines: string[], names: Map<string, string>, threadTs: string | null): ChunkDraft {
  const head = header(channelName, msgs, names, Boolean(threadTs));
  const text = lines.join('\n');
  return {
    id: `${channelId}:${unit}:${part}`,
    channelId,
    unit,
    threadTs,
    tsStart: msgs[0]!.ts,
    tsEnd: msgs[msgs.length - 1]!.ts,
    userIds: [...new Set(msgs.map((m) => m.userId).filter((u): u is string => Boolean(u)))],
    header: head,
    text,
    msgCount: msgs.length,
    contentHash: hash(`${head}\n${text}`),
  };
}

/** Split a thread into ≤ MAX_CHUNK_CHARS chunks, overlapping by one message so context carries over. */
export function chunkThread(channelId: string, channelName: string, threadTs: string, msgs: KbMessage[], names: Map<string, string>): ChunkDraft[] {
  const sorted = [...msgs].sort((a, b) => Number.parseFloat(a.ts) - Number.parseFloat(b.ts));
  if (sorted.length === 0) return [];
  const unit = `t:${threadTs}`;
  const rootLine = line(sorted[0]!, names);
  const chunks: ChunkDraft[] = [];
  let bucket: KbMessage[] = [];
  let lines: string[] = [];
  let size = 0;
  for (const msg of sorted) {
    const l = line(msg, names).slice(0, MAX_CHUNK_CHARS);
    if (size + l.length > MAX_CHUNK_CHARS && bucket.length > 0) {
      chunks.push(draft(channelId, channelName, unit, String(chunks.length), bucket, lines, names, threadTs));
      const last = bucket[bucket.length - 1]!;
      // later parts restate the root question so each chunk stands alone
      bucket = [last];
      lines = [`(thread started with) ${rootLine.slice(0, 300)}`, line(last, names)];
      size = lines.join('\n').length;
    }
    if (bucket[bucket.length - 1] !== msg) {
      bucket.push(msg);
      lines.push(l);
      size += l.length + 1;
    }
  }
  if (bucket.length) chunks.push(draft(channelId, channelName, unit, String(chunks.length), bucket, lines, names, threadTs));
  return chunks;
}

/** Group a day's un-threaded messages into conversation windows. */
export function chunkDay(channelId: string, channelName: string, day: string, msgs: KbMessage[], names: Map<string, string>): ChunkDraft[] {
  const sorted = [...msgs].sort((a, b) => Number.parseFloat(a.ts) - Number.parseFloat(b.ts));
  const unit = `d:${day}`;
  const chunks: ChunkDraft[] = [];
  let bucket: KbMessage[] = [];
  let lines: string[] = [];
  let size = 0;
  const flush = () => {
    if (bucket.length) chunks.push(draft(channelId, channelName, unit, bucket[0]!.ts, bucket, lines, names, null));
    bucket = [];
    lines = [];
    size = 0;
  };
  for (const msg of sorted) {
    const l = line(msg, names).slice(0, WINDOW_MAX_CHARS);
    const prev = bucket[bucket.length - 1];
    if (prev && (Number.parseFloat(msg.ts) - Number.parseFloat(prev.ts) > WINDOW_GAP_SEC || size + l.length > WINDOW_MAX_CHARS)) flush();
    bucket.push(msg);
    lines.push(l);
    size += l.length + 1;
  }
  flush();
  return chunks;
}

/** Strip noise: very short acknowledgements and bot join/leave chatter don't deserve their own chunk. */
export function isIndexable(text: string): boolean {
  const t = text.replace(/:[a-z0-9_+-]+:/g, '').replace(/<[^>]+>/g, '').trim();
  return t.length >= 3;
}
