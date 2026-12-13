import './setup.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { getDb } from '../src/db/index.js';
import { chunkDay, chunkThread, unitFor, type KbMessage } from '../src/knowledge/chunker.js';
import { rankExperts } from '../src/knowledge/expertise.js';
import { processDirty, storeMessages } from '../src/knowledge/indexer.js';
import { searchKnowledge } from '../src/knowledge/search.js';
import { vectorCache } from '../src/knowledge/vectors.js';
import { freshDb, installFakes } from './setup.js';

beforeEach(() => {
  freshDb();
  installFakes();
  vectorCache.reset();
});

const base = 1767225600; // 2026-01-01T00:00:00Z
const msg = (channelId: string, offsetSec: number, userId: string, text: string, extra: Partial<KbMessage> = {}): KbMessage => ({
  channelId,
  ts: `${base + offsetSec}.000100`,
  threadTs: null,
  userId,
  text,
  replyCount: 0,
  ...extra,
});

test('units: replies and roots go to thread units, others to day windows', () => {
  assert.equal(unitFor({ ts: '1.0', threadTs: null, replyCount: 0 }), `d:1970-01-01`);
  assert.equal(unitFor({ ts: '1.0', threadTs: null, replyCount: 3 }), 't:1.0');
  assert.equal(unitFor({ ts: '2.0', threadTs: '1.0', replyCount: 0 }), 't:1.0');
});

test('chunkers produce contextual headers and split windows on gaps', () => {
  const names = new Map([
    ['UA', 'Alice'],
    ['UB', 'Bob'],
  ]);
  const day = chunkDay('C1', 'eng', '2026-01-01', [msg('C1', 0, 'UA', 'morning all'), msg('C1', 60, 'UB', 'hi!'), msg('C1', 3 * 3600, 'UA', 'later topic about deploys')], names);
  assert.equal(day.length, 2);
  assert.ok(day[0]!.header.startsWith('#eng · 2026-01-01 · Alice, Bob'));
  const thread = chunkThread('C1', 'eng', `${base}.000100`, [msg('C1', 0, 'UA', 'root question'), msg('C1', 10, 'UB', 'answer', { threadTs: `${base}.000100` })], names);
  assert.equal(thread.length, 1);
  assert.ok(thread[0]!.text.includes('Bob: answer'));
  assert.ok(thread[0]!.header.endsWith('thread'));
});

test('long threads are split with the root restated', () => {
  const root = `${base}.000100`;
  const msgs = [msg('C1', 0, 'UA', 'What is our database plan?')];
  for (let i = 1; i < 30; i++) msgs.push(msg('C1', i, 'UB', `reply ${i} `.repeat(15), { threadTs: root }));
  const chunks = chunkThread('C1', 'eng', root, msgs, new Map());
  assert.ok(chunks.length > 1);
  assert.ok(chunks[1]!.text.startsWith('(thread started with)'));
});

test('indexes, searches hybrid, and enforces private-channel access', async () => {
  getDb().prepare(`INSERT INTO kb_channels(channel_id, name, is_private, updated_at) VALUES ('CPUB','eng',0,0), ('CPRIV','leadership',1,0)`).run();
  const root = `${base + 100}.000100`;
  storeMessages([
    msg('CPUB', 100, 'UA', 'Should we migrate the billing database to Postgres?', { replyCount: 2 }),
    msg('CPUB', 160, 'UB', 'Yes — Postgres gives us JSONB and better tooling. Decided: migrate in Q2.', { threadTs: root }),
    msg('CPUB', 220, 'UC', 'I can own the migration runbook', { threadTs: root }),
    msg('CPUB', 9000, 'UA', 'lunch at noon?'),
    msg('CPRIV', 500, 'UD', 'Confidential: Postgres migration budget is $40k'),
  ]);
  const rebuilt = await processDirty();
  assert.ok(rebuilt >= 3);
  const count = (getDb().prepare('SELECT COUNT(*) n FROM kb_chunks WHERE embedding IS NOT NULL').get() as { n: number }).n;
  assert.ok(count >= 3);

  const pub = await searchKnowledge({ query: 'postgres billing database migration', privateAccess: new Set() });
  assert.ok(pub.length >= 1);
  assert.equal(pub[0]!.channelId, 'CPUB');
  assert.ok(pub[0]!.text.includes('JSONB'));
  assert.ok(!pub.some((h) => h.channelId === 'CPRIV'), 'private channel must be hidden from non-members');

  const member = await searchKnowledge({ query: 'postgres migration budget', privateAccess: new Set(['CPRIV']) });
  assert.ok(member.some((h) => h.channelId === 'CPRIV'));

  const filtered = await searchKnowledge({ query: 'postgres', privateAccess: 'all', userId: 'UC' });
  assert.ok(filtered.every((h) => h.userIds.includes('UC')));
});

test('editing a thread rebuilds its chunk (no stale duplicates)', async () => {
  const root = `${base}.000100`;
  storeMessages([msg('C1', 0, 'UA', 'deploy question', { replyCount: 1 }), msg('C1', 5, 'UB', 'old answer', { threadTs: root })]);
  await processDirty();
  storeMessages([msg('C1', 5, 'UB', 'corrected answer about canary deploys', { threadTs: root })]);
  await processDirty();
  const rows = getDb().prepare(`SELECT text FROM kb_chunks WHERE unit = ?`).all(`t:${root}`) as { text: string }[];
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.text.includes('corrected answer'));
  const hits = await searchKnowledge({ query: 'canary deploys', privateAccess: 'all' });
  assert.equal(hits.length, 1);
});

test('expertise ranking credits frequent participants', () => {
  const hit = (userIds: string[]) => ({ id: Math.random().toString(), channelId: 'C', channelName: 'c', header: '', text: '', threadTs: null, tsStart: '1', tsEnd: '1', userIds, score: 1 });
  const ranked = rankExperts([hit(['UA', 'UB']), hit(['UA']), hit(['UC', 'UA', 'bot:B1'])], new Set(['UC']));
  assert.equal(ranked[0]!.userId, 'UA');
  assert.ok(!ranked.some((r) => r.userId === 'UC' || r.userId.startsWith('bot:')));
});
