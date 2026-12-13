import './setup.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { appendToBlock, getBlock, replaceInBlock } from '../src/memory/blocks.js';
import {
  addMemory,
  canModify,
  getMemory,
  listMemories,
  rrf,
  scoreMemory,
  searchMemories,
  supersedeMemory,
} from '../src/memory/store.js';
import { runExtraction } from '../src/memory/extractor.js';
import { setIncognito } from '../src/memory/prefs.js';
import { FakeLLM, freshDb, installFakes } from './setup.js';

beforeEach(() => {
  freshDb();
  installFakes();
});

const alice = { userId: 'UALICE', channelId: 'CENG' };
const bob = { userId: 'UBOB', channelId: 'COTHER' };

test('scoring prefers relevant, recent, important memories', () => {
  const fresh = scoreMemory({ relevance: 0.8, ageDays: 1, importance: 8, kind: 'fact' });
  const stale = scoreMemory({ relevance: 0.8, ageDays: 400, importance: 8, kind: 'fact' });
  const trivial = scoreMemory({ relevance: 0.8, ageDays: 1, importance: 1, kind: 'fact' });
  assert.ok(fresh > stale && fresh > trivial);
  // preferences decay slower than events
  assert.ok(scoreMemory({ relevance: 0.5, ageDays: 60, importance: 5, kind: 'preference' }) > scoreMemory({ relevance: 0.5, ageDays: 60, importance: 5, kind: 'event' }));
});

test('RRF fuses rankings', () => {
  const s = rrf([
    ['a', 'b', 'c'],
    ['b', 'a'],
  ]);
  assert.ok(s.get('a')! > s.get('c')!);
  assert.ok(Math.abs(s.get('a')! - s.get('b')!) < 1e-9);
});

test('hybrid recall finds the right memory and respects privacy scopes', async () => {
  await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'preference', content: 'Alice prefers bullet point answers with no emojis', createdBy: 'UALICE' });
  await addMemory({ scope: 'user', scopeId: 'UBOB', kind: 'fact', content: 'Bob is allergic to peanuts', createdBy: 'UBOB' });
  await addMemory({ scope: 'team', scopeId: 'global', kind: 'decision', content: 'The team decided to deploy every Tuesday', createdBy: 'UALICE' });
  await addMemory({ scope: 'channel', scopeId: 'CENG', kind: 'fact', content: 'The eng channel tracks the Postgres migration', createdBy: 'UALICE' });

  const hits = await searchMemories('how does alice like answers formatted? bullet points', alice, { minScore: 0 });
  assert.equal(hits[0]?.content, 'Alice prefers bullet point answers with no emojis');

  // Bob can't see Alice's private memory or the eng channel memory from another channel
  const bobHits = await searchMemories('alice bullet point answers postgres migration', bob, { minScore: 0 });
  assert.ok(!bobHits.some((m) => m.scopeId === 'UALICE' || m.scopeId === 'CENG'));
  // but team knowledge is shared
  assert.ok((await searchMemories('when do we deploy tuesday', bob, { minScore: 0 })).some((m) => m.kind === 'decision'));
});

test('duplicates are reinforced, not duplicated', async () => {
  const a = await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'Alice works on the payments team', importance: 4 });
  const b = await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'alice works on the Payments team!', importance: 7 });
  assert.equal(a.id, b.id);
  assert.equal(listMemories('user', 'UALICE').length, 1);
  assert.equal(getMemory(a.id)!.importance, 7);
});

test('superseding keeps history (bi-temporal)', async () => {
  const old = await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'Alice is based in Phoenix' });
  const next = await supersedeMemory(old.id, 'Alice moved to Seattle in March');
  assert.ok(next && next.id !== old.id);
  const archived = getMemory(old.id)!;
  assert.ok(archived.invalidAt);
  assert.equal(archived.supersededBy, next!.id);
  const hits = await searchMemories('where is alice based', alice, { minScore: 0 });
  assert.ok(hits.every((h) => h.id !== old.id));
});

test('secrets never get stored', async () => {
  const m = await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'Alice API key is sk-proj-abcdefghijklmnopqrstuvwxyz' });
  assert.ok(!m.content.includes('sk-proj-abc'));
});

test('modification rights', async () => {
  const mine = await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'Alice likes tea' });
  assert.ok(canModify(mine, alice, false));
  assert.ok(!canModify(mine, bob, false));
  assert.ok(canModify(mine, bob, true));
});

test('core memory blocks enforce limits and edits', () => {
  assert.ok(getBlock('persona', {}).includes('AI teammate'));
  const r = appendToBlock('human', { userId: 'UALICE' }, 'Role: data engineer', 'test');
  assert.ok(r.ok);
  assert.ok(replaceInBlock('human', { userId: 'UALICE' }, 'data engineer', 'staff data engineer', 'test').ok);
  assert.ok(getBlock('human', { userId: 'UALICE' }).includes('staff data engineer'));
  assert.equal(replaceInBlock('human', { userId: 'UALICE' }, 'not there', 'x', 'test').ok, false);
  const huge = appendToBlock('human', { userId: 'UALICE' }, 'x'.repeat(2000), 'test');
  assert.equal(huge.ok, false);
});

test('extractor applies add/update/invalidate operations within scope', async () => {
  const existing = await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'Alice is on the search team' });
  const stranger = await addMemory({ scope: 'user', scopeId: 'UBOB', kind: 'fact', content: 'Bob is on the search team too' });
  const llm = new FakeLLM([
    {
      text: JSON.stringify({
        operations: [
          { op: 'update', id: existing.id, content: 'Alice moved from search to the payments team' },
          { op: 'add', scope: 'team', kind: 'decision', content: 'Payments launches v2 on May 1', importance: 8 },
          { op: 'invalidate', id: stranger.id }, // not visible to Alice → must be ignored
          { op: 'profile', content: 'Team: payments' },
        ],
      }),
    },
  ]);
  installFakes(llm);
  const stats = await runExtraction({
    sessionId: 's1',
    userId: 'UALICE',
    userName: 'Alice',
    channelId: 'CENG',
    channelName: 'eng',
    isDM: false,
    exchanges: [{ user: 'I moved to payments; we launch v2 May 1', assistant: 'Congrats!' }],
  });
  assert.deepEqual(stats, { added: 1, updated: 1, invalidated: 0 });
  assert.ok(getMemory(existing.id)!.invalidAt);
  assert.equal(getMemory(stranger.id)!.invalidAt, null);
  assert.ok(getBlock('human', { userId: 'UALICE' }).includes('Team: payments'));
});

test('DM content never becomes team memory', async () => {
  installFakes(new FakeLLM([{ text: '{"operations":[{"op":"add","scope":"team","kind":"fact","content":"Secret project codename is Falcon","importance":6}]}' }]));
  await runExtraction({ sessionId: 's2', userId: 'UALICE', userName: 'Alice', channelId: null, channelName: null, isDM: true, exchanges: [{ user: 'x', assistant: 'y' }] });
  assert.equal(listMemories('team', 'global').length, 0);
  assert.equal(listMemories('user', 'UALICE').length, 1);
});

test('incognito users are not remembered', async () => {
  setIncognito('UALICE', true);
  const { scheduleExtraction } = await import('../src/memory/extractor.js');
  scheduleExtraction({ sessionId: 's3', userId: 'UALICE', userName: 'Alice', channelId: null, channelName: null, isDM: true, exchanges: [{ user: 'remember x', assistant: 'ok' }] });
  const { flushExtractions } = await import('../src/memory/extractor.js');
  await flushExtractions();
  assert.equal(listMemories('user', 'UALICE').length, 0);
});

test('shared channels only recall how a person likes things, not their private facts', async () => {
  await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'fact', content: 'Alice is interviewing at another company', createdBy: 'UALICE' });
  await addMemory({ scope: 'user', scopeId: 'UALICE', kind: 'preference', content: 'Alice wants short answers', createdBy: 'UALICE' });
  const dm = await searchMemories('alice interviewing short answers', { userId: 'UALICE', channelId: null }, { minScore: 0 });
  assert.equal(dm.length, 2);
  const shared = await searchMemories('alice interviewing short answers', alice, { minScore: 0, userKinds: ['preference', 'procedure'] });
  assert.deepEqual(shared.map((m) => m.content), ['Alice wants short answers']);
});

test('audience detection', async () => {
  const { isSharedContext, privateAccessFor } = await import('../src/knowledge/access.js');
  assert.equal(isSharedContext({ surface: 'slack', channelId: 'D123' }), false);
  assert.equal(isSharedContext({ surface: 'slack', channelId: 'C123' }), true);
  assert.equal(isSharedContext({ surface: 'cli', channelId: 'C123' }), false);
  assert.equal(await privateAccessFor({ surface: 'cli', userId: 'U', channelId: null }), 'all');
  // without Slack membership data, private content is hidden
  assert.equal(((await privateAccessFor({ surface: 'slack', userId: 'U', channelId: 'CPRIV' })) as Set<string>).size, 0);
});
